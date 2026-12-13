// The editor's part in where a Work's Paragraphs end (ADR 0024, paragraphs.ts): which way the
// Work in this editor has it, for its Mods; and at every line ending, a little space after each
// Paragraph and a mark beside each blank line that is a Gap. Kept apart from paragraphs.ts, which
// the Prose stats worker reads without an editor.

import { type EditorState, type Extension, Facet, RangeSetBuilder, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { continues, gapsOf } from "./paragraphs";

/** Do the Paragraphs of the Work in this editor end at every line ending? (The last one given wins.) */
export const atEveryLineFacet = Facet.define<boolean, boolean>({
  combine: (values) => values[values.length - 1] ?? false,
});

export const atEveryLine = (state: EditorState) => state.facet(atEveryLineFacet);

/** A line that ends a Paragraph: a little space after it. */
const paragraphEnd = Decoration.line({ class: "cm-paragraph-end" });
/** A blank line that is a Gap: marked in the margin. */
const gapLine = Decoration.line({ class: "cm-gap", attributes: { title: "A Gap: the Look decides how it prints" } });

/** Where a text's Gaps are, worked out once per version of the text. */
const gapsCache = new WeakMap<Text, { at: number; end: number }[]>();
function gapsIn(doc: Text) {
  let found = gapsCache.get(doc);
  if (!found) {
    found = gapsOf(doc.toString());
    gapsCache.set(doc, found);
  }
  return found;
}

/**
 * The lines in view that end a Paragraph (not blank, not going on after `\`, and not just
 * before a blank line, which sets them apart already), and the blank lines that are Gaps.
 */
function decorate(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  const gaps = gapsIn(doc);
  let g = 0;
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to;) {
      const line = doc.lineAt(pos);
      if (line.text.trim() === "") {
        // Inside a Gap: from just after its first line ending to the line its Paragraph starts on.
        while (g < gaps.length && gaps[g].end < line.from) g++;
        if (g < gaps.length && gaps[g].at < line.from && line.from <= gaps[g].end) builder.add(line.from, line.from, gapLine);
      } else if (line.number < doc.lines && !continues(line.text)) {
        if (doc.line(line.number + 1).text.trim() !== "") builder.add(line.from, line.from, paragraphEnd);
      }
      pos = line.to + 1;
    }
  }
  return builder.finish();
}

const paragraphPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) {
    this.decorations = decorate(view);
  }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged) this.decorations = decorate(u.view);
  }
}, { decorations: (v) => v.decorations });

/**
 * For a Work's editor: where its Paragraphs end, and at every line ending, a little space after
 * each one, so a wrapped Paragraph reads apart from the next, and a mark beside each blank line
 * that is a Gap. Both are the editor's own: they add nothing to the text and never reach the
 * pages.
 */
export function paragraphs(atLine: boolean): Extension {
  return atLine ? [atEveryLineFacet.of(true), paragraphPlugin] : atEveryLineFacet.of(false);
}
