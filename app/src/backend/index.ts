// The only way the interface reaches the Rust side: `backend.get_preamble({ id })`, typed from
// the table (./table.ts). Behind it is an adapter: Tauri's in the app (./tauri.ts), the in-memory
// Vault in the tests (./memory.ts). Vite picks which (vite.config.ts, "backend-adapter").
//
// A failed command rejects with Rust's message, a string, unchanged.
//
// `backend.on("themes-changed", fn)` listens for an event Rust sends, and gives back how to stop.
// `backend.window` is the app's window (its frame, title and size).

import initial from "backend-adapter";
import { commands, type Args, type Command, type Commands, type Cmd, type EventName, type Payload, type Result } from "./table";

/** The app's window. Where there's none (Android, which fills the screen), every call rejects. */
export type AppWindow = {
  /** Has it the system's frame? */
  isDecorated(): Promise<boolean>;
  isMaximized(): Promise<boolean>;
  toggleMaximize(): Promise<void>;
  minimize(): Promise<void>;
  close(): Promise<void>;
  /** Moves the window with the mouse, from a press until it's let go. */
  startDragging(): Promise<void>;
  setTitle(title: string): Promise<void>;
  /** `fn` after each change of size (maximizing too); resolves with how to stop. */
  onResized(fn: () => void): Promise<() => void>;
};

const WINDOW_CALLS = ["isDecorated", "isMaximized", "toggleMaximize", "minimize", "close", "startDragging", "setTitle", "onResized"] as const satisfies readonly (keyof AppWindow)[];

/** What answers the commands, sends the events and is the window. */
export type Adapter = {
  /** Called in the order the commands were made; the answers may settle in any order. */
  invoke<K extends Command>(name: K, args: Args<K>): Promise<Result<K>>;
  /**
   * `fn` gets what each `event` carries, from now until the function given back is called. Never
   * misses an event sent by a command started after it.
   */
  on<E extends EventName>(event: E, fn: (payload: Payload<E>) => void): () => void;
  window: AppWindow;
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

/** Each method stands alone (`const get = backend.get_preamble` works), and so does `on` and each of `window`'s. */
export const backend = {
  ...(Object.fromEntries(
    (Object.keys(commands) as Command[]).map((name) => [name, (args?: Args<Command>) => adapter.invoke(name, args as never)]),
  ) as Methods<Commands>),
  on: <E extends EventName>(event: E, fn: (payload: Payload<E>) => void): (() => void) => adapter.on(event, fn),
  window: Object.fromEntries(
    WINDOW_CALLS.map((call) => [call, (...args: unknown[]) => (adapter.window[call] as (...args: unknown[]) => unknown)(...args)]),
  ) as AppWindow,
};
