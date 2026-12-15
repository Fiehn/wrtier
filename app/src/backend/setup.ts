// Vitest's setup (vite.config.ts): every test starts with a fresh in-memory Vault behind the
// backend, and fails if it asked for a command the in-memory backend has no handler for.

import { afterEach, beforeEach, expect } from "vitest";
import { setWorkOrdering, useBackend } from "./index";
import { freshMemory, memory } from "./memory";

beforeEach(() => {
  useBackend(freshMemory());
  setWorkOrdering(null); // no Work's edits to wait for, unless a test gives a way
});

afterEach(() => {
  expect(memory.unimplemented, "commands the in-memory backend has no handler for").toEqual([]);
});
