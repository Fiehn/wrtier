// A Style library file open in a tab: saved to its file, and taken in again when the file
// changes on disk, never over what's typed and not saved yet.

import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { beforeEach, describe, expect, it } from "vitest";
import { memory } from "./backend/memory";
import { fromDisk, LibraryFile } from "./libraryfile";

const PATH = "styles/Courier voice.typ";

/** As much of an editor as a library file uses: its text, and changes to it (each one's `fromDisk`, kept). */
function editor(text: string) {
  const view = {
    state: EditorState.create({ doc: text }),
    fromDisk: [] as (boolean | undefined)[],
    dispatch(spec: TransactionSpec) {
      const tr = view.state.update(spec);
      view.fromDisk.push(tr.annotation(fromDisk));
      view.state = tr.state;
    },
  };
  return view;
}

/** The library file open with `text` in its editor; the errors it says, in `errors`. */
function opened(text: string) {
  const errors: string[] = [];
  const file = new LibraryFile(PATH, (message) => errors.push(message));
  const view = editor(text);
  file.view = view as unknown as EditorView;
  return { file, view, errors };
}

/** Typing: the text becomes `text`. */
function type(file: LibraryFile, view: ReturnType<typeof editor>, text: string) {
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  file.edited();
}

beforeEach(() => {
  memory.vault.library[PATH] = "// Style: Courier voice\n";
});

describe("a Style library file open in a tab", () => {
  it("saves what's typed to its file", async () => {
    const { file, view } = opened("// Style: Courier voice\n");
    type(file, view, "// Style: Courier voice\n#set text(font: \"Courier\")\n");
    await file.flush();
    expect(memory.vault.library[PATH]).toBe("// Style: Courier voice\n#set text(font: \"Courier\")\n");
    expect(memory.calls("write_library")).toHaveLength(1);
  });

  it("saves nothing when nothing was typed", async () => {
    const { file } = opened("// Style: Courier voice\n");
    await file.flush();
    expect(memory.calls("write_library")).toEqual([]);
  });

  it("says when it couldn't be saved, and saves it with the next try", async () => {
    let full = true;
    memory.handle("write_library", ({ path, text }, vault) => {
      if (full) throw "There's no room left on the disk.";
      vault.library[path] = text;
      return null;
    });
    const { file, view, errors } = opened("// Style: Courier voice\n");
    type(file, view, "// Style: Courier voice\n// louder\n");
    await file.flush();
    expect(errors).toEqual([`${PATH} couldn't be saved: There's no room left on the disk.`]);
    full = false;
    await file.flush();
    expect(memory.vault.library[PATH]).toBe("// Style: Courier voice\n// louder\n");
  });

  it("takes the file in again when it changed on disk, marked as from the disk", async () => {
    const { file, view } = opened("// Style: Courier voice\n");
    memory.vault.library[PATH] = "// Style: Courier voice\n// from another Device\n";
    expect(await file.reload()).toBe(true);
    expect(view.state.doc.toString()).toBe("// Style: Courier voice\n// from another Device\n");
    expect(view.fromDisk).toEqual([true]);
  });

  it("keeps what's typed and not saved yet over the file on disk", async () => {
    const { file, view } = opened("// Style: Courier voice\n");
    type(file, view, "// mine\n");
    memory.vault.library[PATH] = "// theirs\n";
    expect(await file.reload()).toBe(true);
    expect(view.state.doc.toString()).toBe("// mine\n");
    await file.flush();
  });

  it("is gone when its file is", async () => {
    const { file } = opened("// Style: Courier voice\n");
    delete memory.vault.library[PATH];
    expect(await file.reload()).toBe(false);
  });
});
