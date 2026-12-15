// Asking Rust for a Work's Inclusions again (every 2 s, and after a save), so they follow the
// Works they include. The editor sends the stamps of the ones it holds, and is sent in full only
// those that changed: the rest come as where they are, and it keeps what it has of them.

import type { EditorState, TransactionSpec } from "@codemirror/state";
import { backend } from "./backend";
import { inclusionsOf, setInclusions } from "./inclusions";
import type { CommentHighlight } from "./bindings/CommentHighlight";
import type { InclusionView } from "./bindings/InclusionView";

/** What a poll found. */
export type Polled = {
  /** How many Inclusions Rust has for the Work. */
  count: number;
  /** What the editor shows changed (an Inclusion did, or one came or went), and it was set. */
  changed: boolean;
  /** Their Comments changed with it (the Comments panel lists them). */
  commentsChanged: boolean;
};

/** A Work's editor, as a poll uses it. */
export type InclusionsEditor = { readonly state: EditorState; dispatch(spec: TransactionSpec): void };

const sameComments = (a: CommentHighlight[], b: CommentHighlight[]) => a.length === b.length && JSON.stringify(a) === JSON.stringify(b);

/**
 * Asks for the Work `id`'s Inclusions as they are now, and shows any that changed. `fits`: is
 * the answer still for the text as it is (nothing typed meanwhile has yet to reach Rust)? If not,
 * or if the text changed while it asked, nothing is set: they're asked for again next time.
 */
export async function pollInclusions(id: string, view: InclusionsEditor, fits: () => boolean): Promise<Polled> {
  const asked = view.state.doc;
  const held = inclusionsOf(view.state);
  const answer = await backend.get_inclusions({ id, held: held.map((v) => v.stamp) });
  const polled: Polled = { count: answer.length, changed: false, commentsChanged: false };
  if (!fits() || view.state.doc !== asked) return polled;
  const byStamp = new Map(held.map((v) => [v.stamp, v]));
  const byPlace = new Map(held.map((v) => [v.at, v]));
  const views: InclusionView[] = answer.map((now) => {
    if (now.kind === "held") {
      // Only stamps it sent come back held.
      const had = byStamp.get(now.stamp)!;
      return had.at === now.at ? had : { ...had, at: now.at };
    }
    const { kind: _, ...shown } = now;
    // A Comment on it came, went or changed (it's new, or it was another Inclusion there).
    const before = byPlace.get(shown.at);
    if (!sameComments(before?.comments ?? [], shown.comments)) polled.commentsChanged = true;
    return shown;
  });
  // One that went takes its Comments with it.
  const places = new Set(views.map((v) => v.at));
  if (held.some((v) => !places.has(v.at) && v.comments.length > 0)) polled.commentsChanged = true;
  polled.changed = views.length !== held.length || views.some((v, i) => v !== held[i]);
  if (polled.changed) view.dispatch({ effects: setInclusions.of(views) });
  return polled;
}
