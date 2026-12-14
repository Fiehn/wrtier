// The migration shim (deleted with the last module still calling `invoke`): a stand-in for
// Tauri's IPC internals that hands every command to the in-memory backend, so the modules not
// yet moved onto `backend` reach the same in-memory Vault as those that are. Their `listen` hears
// what the in-memory backend emits. The window is the backend's (`backend.window`), so Tauri's
// own window calls are left unanswered, as any command the in-memory backend doesn't know.

import type { Memory } from "../memory";
import type { Command, EventName } from "../table";

/** What Tauri's library finds on the window (`window.__TAURI_INTERNALS__` and the event plugin's). */
export type TauriInternals = {
  __TAURI_INTERNALS__?: unknown;
  __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown;
};

/** Puts `memory` behind Tauri's IPC internals on `target` (the page's window). */
export function installShim(target: TauriInternals, memory: Memory) {
  let nextCallback = 1;
  const callbacks = new Map<number, (event: unknown) => void>();
  let nextListener = 1;
  /** Each `listen`'s way to stop, by its event ID. */
  const listeners = new Map<number, () => void>();
  const unlisten = (eventId: number) => {
    listeners.get(eventId)?.();
    listeners.delete(eventId);
  };
  /** Tauri's event plugin: `listen` joins the in-memory backend's events, in Tauri's envelope. */
  const plugins: Record<string, (args: Record<string, unknown>) => unknown> = {
    "plugin:event|listen": ({ event, handler }) => {
      const id = nextListener++;
      listeners.set(id, memory.on(event as EventName, (payload) => callbacks.get(handler as number)?.({ event, id, payload })));
      return id;
    },
    "plugin:event|unlisten": ({ eventId }) => {
      unlisten(eventId as number);
      return null;
    },
  };
  target.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: (_event: string, eventId: number) => unlisten(eventId) };
  target.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    transformCallback(callback: (event: unknown) => void) {
      const id = nextCallback++;
      callbacks.set(id, callback);
      return id;
    },
    unregisterCallback: (id: number) => callbacks.delete(id),
    convertFileSrc: (path: string) => path,
    invoke(cmd: string, args: Record<string, unknown> = {}) {
      const plugin = plugins[cmd];
      if (plugin) return Promise.resolve(plugin(args));
      // A command the in-memory backend has no handler for rejects, and is listed in `unimplemented`.
      return memory.invoke(cmd as Command, args as never);
    },
  };
}
