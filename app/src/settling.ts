// The settled event (one per open Work): fired a pause after the last change to what the views
// beside the editor read, so the count line, the Chapter list, the Footnotes tab, the Prose stats
// and Find in Vault catch up together, once, instead of each on a timer of its own.

import type { EditorState } from "@codemirror/state";
import { inclusionsOf } from "./inclusions";
import { atEveryLine } from "./paragraphview";

/** How long after the last change the event fires. */
export const SETTLE_MS = 300;

/** What a Work's editor changed in one step (a transaction, or a view update). */
export type EditorChange = { startState: EditorState; state: EditorState; docChanged: boolean };

/**
 * Does the change touch what the views read: the text, the Inclusions shown (the tab sets them
 * again only when Rust's answer differs from what's shown), or where Paragraphs end?
 */
const changesReading = ({ startState, state, docChanged }: EditorChange) =>
  docChanged || inclusionsOf(startState) !== inclusionsOf(state) || atEveryLine(startState) !== atEveryLine(state);

export class Settling {
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly settled: () => void) {}

  /** The Work's editor changed: if what the views read changed, the event fires `SETTLE_MS` from now. */
  update(change: EditorChange) {
    if (!changesReading(change)) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.settled(), SETTLE_MS);
  }

  /** The Work's tab closed: nothing more fires. */
  stop() {
    clearTimeout(this.timer);
  }
}
