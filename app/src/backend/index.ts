// The only way the interface reaches the Rust side: `backend.get_preamble({ id })`, typed from
// the table (./table.ts). Behind it is an adapter: Tauri's in the app (./tauri.ts), the in-memory
// Vault in the tests (./memory.ts). Vite picks which (vite.config.ts, "backend-adapter").
//
// A failed command rejects with Rust's message, a string, unchanged.

import initial from "backend-adapter";
import { commands, type Args, type Command, type Commands, type Cmd, type Result } from "./table";

/** What answers the commands. */
export type Adapter = {
  /** Called in the order the commands were made; the answers may settle in any order. */
  invoke<K extends Command>(name: K, args: Args<K>): Promise<Result<K>>;
};

/** A method per command in `table`; a command that takes nothing is called with nothing. */
export type Methods<Table extends Record<string, Cmd<never, unknown>>> = {
  [K in keyof Table]: Table[K] extends Cmd<infer A, infer R>
    ? [A] extends [void] ? () => Promise<R> : (args: A) => Promise<R>
    : never;
};

let adapter: Adapter = initial;

/** Puts `next` behind the backend. For the tests only. */
export function useBackend(next: Adapter): void {
  adapter = next;
}

/** Each method stands alone (`const get = backend.get_preamble` works). */
export const backend = Object.fromEntries(
  (Object.keys(commands) as Command[]).map((name) => [name, (args?: Args<Command>) => adapter.invoke(name, args as never)]),
) as Methods<Commands>;
