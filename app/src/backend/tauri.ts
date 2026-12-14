// The backend in the app: Tauri carries each command to the Rust side. The only module that
// imports Tauri's library.

import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import type { Adapter } from "./index";

export const tauri: Adapter = {
  invoke: (name, args) => invoke(name, args as InvokeArgs | undefined),
};

export default tauri;
