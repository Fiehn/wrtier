// The Rust side imitated in memory, for the tests: a typed Vault and a handler per command it
// knows. It never answers a command it doesn't know with something made up: that call rejects,
// naming the command, and is listed in `unimplemented` (every test fails afterwards if any is).
//
// Everything sent and answered is copied, as if it had gone through JSON to Rust and back.
// Never part of the app's own builds (vite.config.ts checks).

import type { Adapter } from "./index";
import type { Args, Command, Result } from "./table";
import type { PreambleView } from "../bindings/PreambleView";

/** What the in-memory Rust side keeps. */
export type Vault = {
  /** Each Work's Preamble, by the Work's ID. */
  preambles: Record<string, PreambleView>;
};

const emptyVault = (): Vault => ({ preambles: {} });

/** Answers command `K` from the Vault. Rejects (throws) with a string, as Rust does. */
export type Handler<K extends Command> = (args: Args<K>, vault: Vault) => Result<K> | Promise<Result<K>>;
export type Handlers = { [K in Command]?: Handler<K> };

/** As vault.rs says it. */
const notAWork = (id: string) => `not a Work in this Vault: ${JSON.stringify(id)}`;

const workIn = (vault: Vault, id: string): PreambleView => {
  const view = vault.preambles[id];
  if (!view) throw notAWork(id);
  return view;
};

/** The commands the in-memory Vault knows. */
export const handlers: Handlers = {
  get_preamble: ({ id }, vault) => workIn(vault, id),
  // The in-memory Vault opens no Works, so there's never an open Work's state to answer.
  set_preamble: ({ id, preamble }, vault) => {
    workIn(vault, id).preamble = preamble;
    return null;
  },
};

export type Memory = Adapter & {
  vault: Vault;
  /** Every call made, in order, as sent. */
  log: { cmd: Command; args: unknown }[];
  /** What each call of `name` was sent, in order (copies: changing them changes nothing). */
  calls<K extends Command>(name: K): Args<K>[];
  /** Answers `name` with `fn` from now on (until `reset`). */
  handle<K extends Command>(name: K, fn: Handler<K>): void;
  /** The commands asked for that have no handler. */
  unimplemented: Command[];
  /** Starts again: an empty log, no handlers of a test's own, and an empty Vault given to `seed`. */
  reset(seed?: (vault: Vault) => void): void;
};

/** A new in-memory Rust side, answering with `known` (the in-memory Vault's own handlers by default). */
export function createMemory(known: Handlers = handlers): Memory {
  let own: Handlers = {};
  const memory: Memory = {
    vault: emptyVault(),
    log: [],
    unimplemented: [],
    calls: <K extends Command>(name: K) => memory.log.filter((entry) => entry.cmd === name).map((entry) => structuredClone(entry.args) as Args<K>),
    handle: (name, fn) => {
      (own as Record<Command, unknown>)[name] = fn;
    },
    reset: (seed) => {
      own = {};
      memory.log = [];
      memory.unimplemented = [];
      memory.vault = emptyVault();
      seed?.(memory.vault);
    },
    invoke: <K extends Command>(name: K, args: Args<K>) => {
      memory.log.push({ cmd: name, args: structuredClone(args) });
      const handler = (own[name] ?? known[name]) as Handler<K> | undefined;
      if (!handler) {
        memory.unimplemented.push(name);
        return Promise.reject(new Error(`The in-memory backend has no handler for ${name}.`));
      }
      // Answered later, as Rust would be.
      return Promise.resolve().then(() => handler(structuredClone(args), memory.vault)).then((answer) => structuredClone(answer));
    },
  };
  return memory;
}

/** The one behind the backend in the tests: a fresh one for each (src/backend/setup.ts). */
export let memory: Memory = createMemory();

/** Puts a fresh in-memory Rust side in `memory`, and gives it. */
export function freshMemory(): Memory {
  memory = createMemory();
  return memory;
}

export { memory as default };
