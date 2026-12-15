// The Grammar checker Mod (GLOSSARY.md, ADR 0023): what Harper's rules find in the Work's text, as
// Marks. English Works only. The interface reads the text (grammar.ts); Rust runs Harper
// (grammar.rs), which loads the first time a Work with this Mod asks, and never before.
//
// Each look sends Rust only the passages no Work has asked about yet, a few dozen at a time. The
// answers are kept once for every Work and editor (`GrammarAnswers`), by the kind of English and
// the passage's text, for as long as an open Work has the passage. Harper is asked with every rule
// on, so a passage is checked once whatever the Works switch. A rule's Marks follow its setting,
// as "grammar.rule.<rule>" for one Work (and for new Works): "off" (its Marks dropped), "on"
// (shown, though off by default), or unset (as by default), and switching one asks Harper nothing.
// Rules are Harper's own names ("AnA"), and our own CommaSplice (comma_splice.rs); Harper's
// SpellCheck is never on, since the Spellchecker spells.

import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { backend } from "./backend";
import type { Found } from "./bindings/Found";
import type { ModSettings } from "./bindings/ModSettings";
import { isEnglish } from "./dialoguemod";
import { marksFrom } from "./grammar";
import { markSources } from "./marks";
import type { ModContext } from "./mods";
import { proseOf } from "./paragraphview";

export const GRAMMAR = "grammar";
const RULE = `${GRAMMAR}.rule.`;

/** How many passages go to Rust at once: the lock is let go between them, and the answers kept as they come. */
const BATCH = 40;

/**
 * Harper's rules that are off unless a Work switches them on, from a run over a whole novel
 * (docs/v3-plan.md): they mark too much in fiction. SentenceCapitalization fires after "Mr." and "Mrs.".
 * A test in grammar.rs keeps these Harper's names.
 */
export const OFF_BY_DEFAULT = ["LongSentences", "OxfordComma", "BoringWords", "Excellent", "SentenceCapitalization"];

/** The rules off in `settings` (a Work's, or new Works'), by name: those off by default unless switched on, and those switched off. */
export function rulesOff(settings: Record<string, string>): string[] {
  const value = (rule: string) => settings[`${RULE}${rule}`];
  const switchedOff = Object.entries(settings).filter(([k, v]) => k.startsWith(RULE) && v === "off").map(([k]) => k.slice(RULE.length));
  return [...new Set([...OFF_BY_DEFAULT.filter((r) => value(r) !== "on"), ...switchedOff])].sort();
}

/** The setting that switches `rule` on or off: unset where that's its default. */
export function ruleSetting(rule: string, on: boolean): [string, string] {
  const byDefault = !OFF_BY_DEFAULT.includes(rule);
  return [`${RULE}${rule}`, on === byDefault ? "" : on ? "on" : "off"];
}

/** How many passages the answers hold before they forget those no open Work has. */
const KEEP = 4000;

/**
 * What Harper found in each passage it was asked about, with every rule on but SpellCheck
 * (grammar.rs), kept by the kind of English it was checked as and the passage's text; and the
 * answers still awaited. One for every Work and editor, so a passage is checked once however many
 * Works have it, and an editor part made again (its settings changed) still finds them.
 */
export class GrammarAnswers {
  private known = new Map<string, Found[]>();
  private asking = new Map<string, Promise<void>>();
  /** The passages each open Work's editor last looked at. */
  private open = new Map<object, Set<string>>();

  constructor(private readonly keep = KEEP) {}

  /** What Harper found in `text` of a Work in `language`, if it has answered. */
  get(language: string, text: string): Found[] | undefined {
    return this.known.get(keyOf(language, text));
  }

  /**
   * Asks about those of `texts` not known or being asked; resolves when all of `texts` not known
   * are answered (or failed), those already being asked too (WordTypes.ask, syntaxmod.ts).
   */
  ask(language: string, texts: string[]): Promise<void> {
    const waits = new Set<Promise<void>>();
    const missing: string[] = [];
    for (const t of new Set(texts)) {
      const key = keyOf(language, t);
      if (this.known.has(key)) continue;
      const answer = this.asking.get(key);
      if (answer) waits.add(answer);
      else missing.push(t);
    }
    for (let i = 0; i < missing.length; i += BATCH) {
      const batch = missing.slice(i, i + BATCH);
      const keys = batch.map((t) => keyOf(language, t));
      const answer = backend.grammar_check({ language, paragraphs: batch }).then(
        (found) => keys.forEach((k, n) => this.known.set(k, found?.[n] ?? [])),
        () => {}, // asked again at the next look
      ).finally(() => keys.forEach((k) => this.asking.delete(k)));
      keys.forEach((k) => this.asking.set(k, answer));
      waits.add(answer);
    }
    return Promise.all(waits).then(() => {});
  }

  /** The editor `editor` of a Work in `language` now has `texts`: once too much is kept, all but the open Works' passages are forgotten. */
  has(editor: object, language: string, texts: Iterable<string>) {
    this.open.set(editor, new Set([...texts].map((t) => keyOf(language, t))));
    if (this.known.size <= this.keep) return;
    const kept = new Set([...this.open.values()].flatMap((keys) => [...keys]));
    for (const k of [...this.known.keys()]) if (!kept.has(k)) this.known.delete(k);
  }

  /** The editor `editor` closed (or its Grammar checker went): its passages are no longer kept for it. */
  closed(editor: object) {
    this.open.delete(editor);
  }
}

/** The answers' key: Harper checks a passage as a kind of English (grammar.rs `dialect`), so Works in the same kind share it. */
const keyOf = (language: string, text: string) => `${dialectOf(language)}\n${text}`;

/** Every editor's. */
const shared = new GrammarAnswers();

/** The Mod's part in a Work's editor: nothing unless the Work is in English. `answers`: for the tests. */
export function grammarChecker(ctx: ModContext, answers: GrammarAnswers = shared): Extension {
  if (!isEnglish(ctx.language)) return [];
  const language = ctx.language;
  // Harper finds every rule's; the page drops those this Work has off.
  const off = new Set(rulesOff(ctx.settings.work));
  /** This editor part, while an editor has it: what keeps its passages from being forgotten. */
  const editor = {};
  let closed = false;

  return [
    markSources.of({
      mod: GRAMMAR,
      async find(state) {
        // Each passage's running read on one line: headings and Story elements' text are never sent.
        const sent = proseOf(state).passages()
          .map((passage) => ({ passage, text: passage.read("running").line().text }))
          .filter((s) => /\p{L}/u.test(s.text));
        const texts = sent.map((s) => s.text);
        if (!closed) answers.has(editor, language, texts);
        await answers.ask(language, texts);
        return sent.flatMap((s) => marksFrom(s.passage, (answers.get(language, s.text) ?? []).filter((f) => !off.has(f.rule)), GRAMMAR));
      },
    }),
    // Its editor closed, or its part made again (the settings changed): its passages are kept no longer for it.
    ViewPlugin.define(() => ({
      destroy: () => {
        closed = true;
        answers.closed(editor);
      },
    })),
  ];
}

// ---- Its part of the Mods dialog, and of Settings ----

type Save = (scope: "vault" | "work" | "newWorks", key: string, value: string) => void;

const DIALECTS: Record<string, string> = { GB: "British", US: "American", CA: "Canadian", AU: "Australian", IN: "Indian" };

/** The kind of English a Work in `language` is checked as (grammar.rs `dialect`). */
export const dialectOf = (language: string) => DIALECTS[(language.trim().split("-")[1] ?? "").toUpperCase()] ?? "British";

const isRule = (name: string) => /^[A-Za-z0-9-]+$/.test(name);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(label: string, run: () => void, className = ""): HTMLButtonElement {
  const b = el("button", className, label);
  b.type = "button";
  b.addEventListener("click", run);
  return b;
}

/**
 * The Grammar checker's part of the Mods dialog (`scope` "work", with the Work's `language`), and
 * of the Mods for new Works ("newWorks"): which kind of English it checks, and the rules off (by
 * default, or switched off), each switched on by clicking it. Harper has hundreds of rules, so they aren't listed:
 * a rule is switched off from one of its Marks, or here by its name.
 */
export function grammarSettings(settings: ModSettings, scope: "work" | "newWorks", save: Save, language = ""): HTMLElement {
  const box = el("details", "mod-settings");
  box.append(el("summary", "", scope === "work" ? "Rules" : "Rules for new Works"));
  if (scope === "work") {
    box.append(el("p", "muted", isEnglish(language)
      ? `Checked as ${dialectOf(language)} English. Its rules load the first time a Work with it opens, which takes a moment.`
      : `The Work's language is ${language}, and the Grammar checker reads English only, so nothing is marked.`));
  }
  const p = el("p", "mod-verbs");
  p.append("Switched off: ");
  const off = rulesOff(scope === "work" ? settings.work : settings.newWorks);
  if (off.length === 0) p.append("none");
  for (const rule of off) {
    const chip = button(`${rule} ×`, () => save(scope, ...ruleSetting(rule, true)), "mod-verb");
    chip.title = `Check ${rule} again`;
    p.append(chip);
  }
  box.append(p, el("p", "muted", scope === "work"
    ? "Switch a rule off from one of its Marks (“Stop checking this rule in this Work”), or by its name."
    : "New Works start with these rules off. A rule switched off in a Work shows its name in that Work's list."));
  const row = el("div", "mod-verb-add");
  const input = el("input", "");
  input.type = "text";
  input.placeholder = "A rule's name: CommaSplice";
  input.setAttribute("aria-label", "A rule to switch off");
  row.append(input, button("Switch off", () => {
    const name = input.value.trim();
    if (isRule(name)) save(scope, ...ruleSetting(name, false));
  }));
  box.append(row);
  return box;
}
