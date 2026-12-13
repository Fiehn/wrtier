// The editor's part in where a Work's Paragraphs end (ADR 0024, paragraphs.ts): which way the
// Work in this editor has it, for its Mods, and at every line ending, a small gap after each
// Paragraph. Kept apart from paragraphs.ts, which the Prose stats worker reads without an editor.

import { type EditorState, type Extension, Facet, RangeSetBuilder } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { continues } from "./paragraphs";

/** Do the Paragraphs of the Work in this editor end at every line ending? (The last one given wins.) */
export const atEveryLineFacet = Facet.define<boolean, boolean>({
  combine: (values) => values[values.length - 1] ?? false,
});

export const atEveryLine = (state: EditorState) => state.facet(atEveryLineFacet);

// ---- The gap after each Paragraph in the editor ----

const gap = Decoration.line({ class: "cm-paragraph-end" });

/** The lines in view that end a Paragraph: not blank, and not going on after `\`. */
function gaps(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to;) {
      const line = doc.lineAt(pos);
      if (line.number < doc.lines && line.text.trim() !== "" && !continues(line.text)) {
        const next = doc.line(line.number + 1);
        if (next.text.trim() !== "") builder.add(line.from, line.from, gap);
      }
      pos = line.to + 1;
    }
  }
  return builder.finish();
}

const gapPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) {
    this.decorations = gaps(view);
  }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged) this.decorations = gaps(u.view);
  }
}, { decorations: (v) => v.decorations });

/**
 * For a Work's editor: where its Paragraphs end, and at every line ending, a small gap after
 * each one, so a wrapped Paragraph reads apart from the next. The gap is the editor's own: it
 * adds nothing to the text and never reaches the pages. (A blank line needs none.)
 */
export function paragraphs(atLine: boolean): Extension {
  return atLine ? [atEveryLineFacet.of(true), gapPlugin] : atEveryLineFacet.of(false);
}
