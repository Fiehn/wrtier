// How the page starts in e2e mode (./e2e.ts): an in-memory backend whose Vault the WebKit
// tests' `seed` functions (e2e/backend.ts) have filled before its first answer, reachable as
// `window.__backend` for their `onBackend`, and behind Tauri's internals too (./shim.ts).

import { createMemory, type Memory, type Vault } from "../memory";
import { installShim, type TauriInternals } from "./shim";

/** A function `seed` queued before the page loaded: its source, and the argument it's given. */
export type Seed = { fn: string; arg: unknown };

/** What the page's window holds for the WebKit tests. */
export type E2eWindow = TauriInternals & {
  /** Queued by `seed`, in order. */
  __backendSeeds?: Seed[];
  /** The in-memory backend, for `onBackend`. */
  __backend?: Memory;
};

/** A new in-memory backend on `target`, its Vault seeded by the functions queued there. */
export function boot(target: E2eWindow): Memory {
  const memory = createMemory();
  memory.reset((vault) => {
    for (const seed of target.__backendSeeds ?? []) {
      const fn = new Function(`return (${seed.fn})`)() as (vault: Vault, arg: unknown) => void;
      fn(vault, seed.arg);
    }
  });
  installShim(target, memory);
  target.__backend = memory;
  return memory;
}
