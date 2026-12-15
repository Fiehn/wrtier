// Prints the keystroke measurement's table (playwright.measure.config.ts runs this once every
// Work has been measured, e2e/keys.measure.ts), and writes it as Markdown beside the results.

import type { FullConfig } from "@playwright/test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Result, Row } from "./keys.measure";

const ACTIONS = ["type", "backspace", "arrow"] as const;
const ACTION_NAMES = { type: "Type", backspace: "Backspace", arrow: "Arrow" };
const PLACES = ["start", "middle", "end"] as const;
const VIEWS = ["formatted", "raw"] as const;

const ms = (n: number | undefined) => (n === undefined || Number.isNaN(n) ? "–" : n.toFixed(2));
const table = (head: string[], rows: string[][]) =>
  [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");

export default function report(config: FullConfig) {
  const dirs = [...new Set(config.projects.map((p) => join(p.outputDir, "results")))];
  const results: Result[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) if (f.endsWith(".json")) results.push(JSON.parse(readFileSync(join(dir, f), "utf8")));
  }
  if (results.length === 0) return;
  const browsers = [...new Set(results.map((r) => r.browser))].sort();
  const order = (r: Result) => r.work;
  const out: string[] = [];

  out.push("### Works");
  const works = [...new Map(results.map((r) => [r.work, r])).values()];
  const notes = (work: string) => results.filter((r) => r.work === work && r.notes.length).map((r) => `${r.browser}: ${r.notes.join("; ")}`).join(". ");
  out.push(table(["Work", "Words", "Characters", "Notes"], works.map((r) => [r.work, r.words.toLocaleString("en"), r.chars.toLocaleString("en"), notes(r.work)])));
  out.push("", `Browsers: ${browsers.map((b) => `${b} ${results.find((r) => r.browser === b)!.version}`).join(", ")}`);

  const cell = (rows: Row[], view: string, place: string, action: string) => rows.find((x) => x.view === view && x.place === place && x.action === action);

  for (const browser of browsers) {
    out.push("", `### ${browser}: time in view.dispatch per press, median / p95 (ms)`);
    const rows: string[][] = [];
    for (const r of results.filter((r) => r.browser === browser).sort((a, b) => (order(a) < order(b) ? -1 : 1))) {
      for (const view of VIEWS) {
        for (const place of PLACES) {
          rows.push([r.work, view, place, ...ACTIONS.map((a) => {
            const c = cell(r.rows, view, place, a);
            return c ? `${ms(c.median)} / ${ms(c.p95)}` : "–";
          }), ACTIONS.map((a) => ms(cell(r.rows, view, place, a)?.otherPerPress)).join(" · ")]);
        }
      }
    }
    out.push(table(["Work", "View", "Place", ...ACTIONS.map((a) => ACTION_NAMES[a]), "Other dispatches per press (type · Backspace · arrow)"], rows));
  }

  // The novella against the novel: how each grows with the Work's size.
  const novella = (b: string) => results.find((r) => r.browser === b && r.work === "Novella");
  const novel = (b: string) => results.find((r) => r.browser === b && r.work === "Novel");
  if (browsers.some((b) => novella(b) && novel(b))) {
    out.push("", "### Growth with size: Novella against Novel, median ms (start · middle · end)");
    const rows: string[][] = [];
    for (const b of browsers) {
      const small = novella(b);
      const big = novel(b);
      if (!small || !big) continue;
      for (const view of VIEWS) {
        for (const a of ACTIONS) {
          const of = (r: Result) => PLACES.map((p) => cell(r.rows, view, p, a)?.median ?? NaN);
          const s = of(small);
          const l = of(big);
          const mean = (xs: number[]) => xs.reduce((x, y) => x + y, 0) / xs.length;
          rows.push([b, view, ACTION_NAMES[a], s.map(ms).join(" · "), l.map(ms).join(" · "), `×${(mean(l) / mean(s)).toFixed(1)}`]);
        }
      }
    }
    out.push(table(["Browser", "View", "Action", `Novella (${small(results)})`, `Novel (${big(results)})`, "Novel ÷ Novella"], rows));
  }

  // Where the time goes (Chromium's profile): the mean over the three places.
  const profiled = results.filter((r) => r.rows.some((x) => x.breakdown));
  if (profiled.length) {
    const totals = new Map<string, number>();
    for (const r of profiled) for (const x of r.rows) for (const [k, v] of Object.entries(x.breakdown ?? {})) totals.set(k, Math.max(totals.get(k) ?? 0, v));
    const ME = "CodeMirror itself (state, view, DOM)";
    const shown = [...totals].filter(([k, v]) => k !== ME && v >= 0.25).sort((a, b) => b[1] - a[1]).map(([k]) => k);
    out.push("", "### Where the time in view.dispatch goes (Chromium CPU profile, 100 µs sampling): mean ms per press over the three places",
      "", "Each column is the app's code that CodeMirror called (\"file name\": the top-level declaration it is in); what it calls is counted with it. Columns appear if they reach 0.25 ms anywhere.", "");
    const rows: string[][] = [];
    for (const r of profiled.sort((a, b) => (order(a) < order(b) ? -1 : 1))) {
      for (const view of VIEWS) {
        for (const a of ACTIONS) {
          const cells = PLACES.map((p) => cell(r.rows, view, p, a)).filter((x): x is Row => !!x?.breakdown);
          if (!cells.length) continue;
          const mean = (f: (x: Row) => number) => cells.reduce((s, x) => s + f(x), 0) / cells.length;
          const of = (k: string) => mean((x) => x.breakdown![k] ?? 0);
          const rest = mean((x) => Object.entries(x.breakdown!).filter(([k]) => k !== ME && !shown.includes(k)).reduce((s, [, v]) => s + v, 0));
          rows.push([r.work, view, ACTION_NAMES[a], ms(mean((x) => x.profiledPerPress ?? 0)), ms(of(ME)), ...shown.map((k) => ms(of(k))), ms(rest)]);
        }
      }
    }
    out.push(table(["Work", "View", "Action", "Total", "CodeMirror itself", ...shown, "Other app code"], rows));
  }

  const text = out.join("\n");
  const file = join(config.projects[0].outputDir, "keys.md");
  writeFileSync(file, text + "\n");
  console.log(`\n${text}\n\n(Also written to ${file}.)`);
}

function small(results: Result[]) {
  return `${(results.find((r) => r.work === "Novella")?.words ?? 0).toLocaleString("en")} Words`;
}
function big(results: Result[]) {
  return `${(results.find((r) => r.work === "Novel")?.words ?? 0).toLocaleString("en")} Words`;
}
