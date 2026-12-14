// The backend in the app: Tauri carries each command to the Rust side, each event from it, and
// is the window. The only module that imports Tauri's library.

import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Adapter, AppWindow } from "./index";
import { events, type Args, type Command, type EventName } from "./table";
import { createHub } from "./hub";

// Every event in the table, listened for once, now: an `on` made later only joins the hub, so
// it's in place before any command it was made ahead of can send anything.
const hub = createHub();
for (const event of Object.keys(events) as EventName[]) {
  void listen<never>(event, ({ payload }) => hub.emit(event, payload));
}

/** Android has no window: it fills the screen (MainActivity.kt's bridge says it's Android, as in android.ts). */
const hasWindow = () => !("WrtierAndroid" in globalThis);

/** Tauri's current window, or a rejection where there's none. */
function onWindow<R>(call: (window: ReturnType<typeof getCurrentWindow>) => Promise<R>): Promise<R> {
  return hasWindow() ? call(getCurrentWindow()) : Promise.reject("There's no window here.");
}

const window: AppWindow = {
  isDecorated: () => onWindow((w) => w.isDecorated()),
  isMaximized: () => onWindow((w) => w.isMaximized()),
  toggleMaximize: () => onWindow((w) => w.toggleMaximize()),
  minimize: () => onWindow((w) => w.minimize()),
  close: () => onWindow((w) => w.close()),
  startDragging: () => onWindow((w) => w.startDragging()),
  setTitle: (title) => onWindow((w) => w.setTitle(title)),
  onResized: (fn) => onWindow((w) => w.onResized(() => fn())),
};

/** A request whose body is raw bytes, not JSON, with what Rust reads beside them in its headers. */
type RawRequest = { body: Uint8Array; headers: Record<string, string> };

/**
 * The commands that take the request itself (`tauri::ipc::Request`) rather than JSON arguments:
 * each one's request, from its arguments in the table. Every other command goes as JSON.
 */
const raw: { [K in Command]?: (args: Args<K>) => RawRequest } = {
  // The picture's bytes; the Work and the file's name URI-encoded, as a header carries only
  // ASCII (lib.rs decodes them).
  keep_image_bytes: ({ work, name, bytes }) => ({ body: bytes, headers: { work: encodeURIComponent(work), name: encodeURIComponent(name) } }),
};

export const tauri: Adapter = {
  invoke: <K extends Command>(name: K, args: Args<K>) => {
    const request = raw[name]?.(args);
    return request ? invoke(name, request.body, { headers: request.headers }) : invoke(name, args as InvokeArgs | undefined);
  },
  on: hub.on,
  window,
};

export default tauri;
