// The editor: a plain textarea driving the History engine through `edit`, as the app's editor
// does. Each input is sent as the difference from the text the engine has (`shown`). When
// Changes from elsewhere arrived meanwhile, the engine refuses the edit ("stale"); the editor
// then fetches the new text, moves its own edit past the one that arrived, and sends it again.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const ed = $<HTMLTextAreaElement>("editor");

let shown = ""; // the text as the engine has it, at `base`
let base = -1; // the engine's count of arrivals when `shown` was taken
let latest = 0; // the newest count announced
let flushing = false;
let composing = false;

/** Code points in `s` (the engine counts characters, JavaScript counts UTF-16 units). */
function chars(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xd800 || c > 0xdbff) n++;
  }
  return n;
}

interface Diff {
  start: number; // UTF-16 units
  del: number;
  ins: string;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The one replaced stretch that turns `a` into `b`, never splitting a surrogate pair. */
function diff(a: string, b: string): Diff {
  const m = Math.min(a.length, b.length);
  let p = 0;
  while (p < m && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  if (p > 0 && isHigh(a.charCodeAt(p - 1))) p--;
  let s = 0;
  while (s < m - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
  if (s > 0 && isLow(a.charCodeAt(a.length - s))) s--;
  return { start: p, del: a.length - p - s, ins: b.slice(p, b.length - s) };
}

async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    while (ed.value !== shown) {
      const target = ed.value;
      const d = diff(shown, target);
      const index = chars(shown.slice(0, d.start));
      const len = chars(shown.slice(d.start, d.start + d.del));
      try {
        await invoke("edit", { base, index, len, text: d.ins });
        shown = target;
      } catch (e) {
        if (e !== "stale") problem(String(e));
        if (composing) break; // compositionend flushes again
        await rebase();
      }
    }
    if (latest !== base && !composing) await rebase();
  } finally {
    flushing = false;
  }
}

/** Takes in the engine's text, keeping any edit not sent yet, moved past what arrived. */
async function rebase() {
  if (composing) return; // replacing the text mid-word breaks the keyboard's composition
  const { text, serial } = await invoke<{ text: string; serial: number }>("text");
  // From here on, synchronous: no input can come in between.
  const remote = diff(shown, text);
  const local = diff(shown, ed.value);
  const shift = (i: number) => (i >= remote.start + remote.del ? i + remote.ins.length - remote.del : i <= remote.start ? i : remote.start + remote.ins.length);
  let value = text;
  if (local.del > 0 || local.ins.length > 0) {
    if (local.start >= remote.start + remote.del || local.start + local.del <= remote.start) {
      const at = shift(local.start);
      value = text.slice(0, at) + local.ins + text.slice(at + local.del);
    } else {
      problem("an edit overlapping one that arrived was dropped");
    }
  }
  const [selStart, selEnd] = [ed.selectionStart, ed.selectionEnd];
  shown = text;
  base = serial;
  latest = Math.max(latest, serial);
  if (ed.value !== value) {
    ed.value = value;
    ed.setSelectionRange(shift(selStart), shift(selEnd));
  }
}

function problem(p: string) {
  console.warn(p);
}

// ---- Measuring ----

let inputs: number[] = [];
let longFrames: number[] = [];
let lastInput = 0;

ed.addEventListener("input", (e) => {
  const t0 = e.timeStamp;
  lastInput = performance.now();
  requestAnimationFrame(() => inputs.push(performance.now() - t0));
  flush();
});
ed.addEventListener("compositionstart", () => (composing = true));
ed.addEventListener("compositionend", () => {
  composing = false;
  flush();
});

let lastFrame = performance.now();
function frame(now: number) {
  const gap = now - lastFrame;
  lastFrame = now;
  if (gap > 50 && now - lastInput < 1000 && document.visibilityState === "visible") longFrames.push(gap);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

setInterval(() => {
  if (inputs.length === 0 && longFrames.length === 0) return;
  invoke("frontend_metrics", { input: inputs, longFrames });
  inputs = [];
  longFrames = [];
}, 2000);

// Leaving the burst's spot closes it, as in the app.
function cursorMoved() {
  if (flushing || ed.value !== shown) return;
  invoke("cursor", { index: chars(ed.value.slice(0, ed.selectionStart)) });
}
ed.addEventListener("pointerup", cursorMoved);
ed.addEventListener("keyup", (e) => {
  if (e.key.startsWith("Arrow") || ["Home", "End", "PageUp", "PageDown"].includes(e.key)) cursorMoved();
});

listen<number>("changed", (e) => {
  latest = e.payload;
  if (!flushing) flush();
});

// ---- Status, results, settings ----

interface Settings {
  name: string;
  syncthing_mode: boolean;
  iroh_history: string;
  syncthing_history: string;
  peer: string;
  dial: boolean;
  network: string;
  relay_url: string;
  relay_only: boolean;
  syncthing_url: string;
  syncthing_key: string;
}

interface Status {
  endpoint_id: string;
  qr_svg: string;
  device: number;
  settings: Settings;
  history: string;
  connected: string | null;
  rtt_ms: number | null;
  offset_ms: number | null;
  problems: string[];
  peer_summary: string | null;
}

const form = $<HTMLFormElement>("settings-form");
let formFilled = false;

function fillForm(s: Settings) {
  for (const key of ["name", "network", "iroh_history", "syncthing_history", "peer", "relay_url", "syncthing_url", "syncthing_key"] as const) {
    (form.elements.namedItem(key) as HTMLInputElement).value = s[key];
  }
  (form.elements.namedItem("relay_only") as HTMLInputElement).checked = s.relay_only;
  const transport = form.querySelector<HTMLInputElement>(`input[name=transport][value=${s.syncthing_mode ? "syncthing" : "iroh"}]`);
  if (transport) transport.checked = true;
}

let current: Settings | null = null;

async function poll() {
  const st = await invoke<Status>("status");
  current = st.settings;
  const header = $("status");
  const mode = st.settings.syncthing_mode ? "Syncthing" : "iroh";
  if (st.connected) {
    header.className = "connected";
    header.textContent = `${mode} · connected ${st.connected} · round trip ${st.rtt_ms ?? "?"} ms · clock offset ${st.offset_ms ?? "?"} ms · ${st.history}`;
  } else {
    header.className = "";
    const waiting = st.settings.peer ? (st.settings.dial ? "dialing the peer…" : "waiting for the peer to connect…") : "not paired: enter the peer's ID in Settings";
    header.textContent = `${mode} · ${st.endpoint_id ? waiting : "iroh starting…"} · ${st.history}`;
  }
  if (st.endpoint_id && $("my-id").textContent !== st.endpoint_id) {
    $("my-id").textContent = st.endpoint_id;
    $("qr").innerHTML = st.qr_svg;
  }
  if (!formFilled) {
    fillForm(st.settings);
    formFilled = true;
  }
  $("problems-box").hidden = st.problems.length === 0;
  $("problems").innerHTML = "";
  for (const p of st.problems) {
    const li = document.createElement("li");
    li.textContent = p;
    $("problems").append(li);
  }
  if (st.peer_summary) {
    $("peer-box").hidden = false;
    $("peer-text").textContent = st.peer_summary;
  }
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!current) return;
  const v = (k: string) => (form.elements.namedItem(k) as HTMLInputElement).value;
  const settings: Settings = {
    ...current,
    name: v("name"),
    network: v("network"),
    iroh_history: v("iroh_history"),
    syncthing_history: v("syncthing_history"),
    peer: v("peer"),
    relay_url: v("relay_url"),
    relay_only: (form.elements.namedItem("relay_only") as HTMLInputElement).checked,
    syncthing_url: v("syncthing_url"),
    syncthing_key: v("syncthing_key"),
    syncthing_mode: form.querySelector<HTMLInputElement>("input[name=transport]:checked")?.value === "syncthing",
  };
  const restart = await invoke<boolean>("set_settings", { settings });
  $("saved").textContent = restart ? "Saved. Restart the app for the relay change." : "Saved.";
  base = -1; // the Work may have been reopened
  await rebase();
});

$("reset").addEventListener("click", async () => {
  await invoke("reset");
  $("results-box").hidden = true;
});
$("results").addEventListener("click", async () => {
  $("results-text").textContent = await invoke<string>("results");
  $("results-box").hidden = false;
});
$("copy").addEventListener("click", async () => {
  const text = $("results-text").textContent ?? "";
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    getSelection()?.selectAllChildren($("results-text"));
  }
});
$("peer-results").addEventListener("click", async () => {
  const connected = await invoke<boolean>("ask_peer_results");
  if (!connected) {
    $("peer-box").hidden = false;
    $("peer-text").textContent = "Not connected.";
  }
});
$("canary").addEventListener("click", () => {
  const canary = "WRTIER-CANARY-" + Math.random().toString(36).slice(2, 8).toUpperCase();
  const at = ed.selectionEnd;
  ed.setRangeText(` ${canary} `, at, at, "end");
  ed.focus();
  const note = $("canary-note");
  note.hidden = false;
  note.textContent = `Typed ${canary}. Search the packet capture for it (and for "WRTIER-CANARY"): it must not be found.`;
  flush();
});

rebase().then(flush);
setInterval(poll, 1000);
poll();
