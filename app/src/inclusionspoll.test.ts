import { describe, expect, it, vi } from "vitest";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import { memory } from "./backend/memory";
import { INCLUSION, inclusions, inclusionsOf } from "./inclusions";
import { pollInclusions } from "./inclusionspoll";

/** "Book", which includes "Rain" and then "Sun", in the in-memory Vault. */
function book() {
  memory.vault.texts.Rain = "The rain had stopped.";
  memory.vault.texts.Sun = "It was sunny.";
  memory.vault.texts.Book = `Stories.\n${INCLUSION}\n${INCLUSION}`;
  memory.vault.included.Book = [{ work: "Rain", chapter: null }, { work: "Sun", chapter: null }];
}

/** Book's editor, on a stand-in for its view (a real EditorState), noting what it's told. */
function editor() {
  const view = {
    state: EditorState.create({ doc: memory.vault.texts.Book, extensions: [inclusions()] }),
    dispatch: vi.fn((spec: TransactionSpec) => {
      view.state = view.state.update(spec).state;
    }),
  };
  return view;
}

const always = () => true;

describe("asking for a Work's Inclusions again", () => {
  it("sends the stamps the editor holds, and with nothing changed dispatches nothing", async () => {
    book();
    const view = editor();
    const first = await pollInclusions("Book", view, always);
    expect(first).toEqual({ count: 2, changed: true, commentsChanged: false });
    expect(inclusionsOf(view.state).map((v) => v.text)).toEqual(["The rain had stopped.", "It was sunny."]);
    expect(view.dispatch).toHaveBeenCalledTimes(1);

    const shown = inclusionsOf(view.state);
    const again = await pollInclusions("Book", view, always);
    expect(again).toEqual({ count: 2, changed: false, commentsChanged: false });
    expect(view.dispatch).toHaveBeenCalledTimes(1);
    expect(inclusionsOf(view.state)).toBe(shown);
    expect(memory.calls("get_inclusions")[1]).toEqual({ id: "Book", held: shown.map((v) => v.stamp) });
  });

  it("updates only the Inclusion of an included Work that changed, and says when its Comments did", async () => {
    book();
    const view = editor();
    await pollInclusions("Book", view, always);
    const [rain, sun] = inclusionsOf(view.state);
    memory.vault.texts.Rain = "The rain had stopped. She went home.";
    memory.vault.includedComments.Rain = [{ id: "c1", from: 4, to: 8, sender: "author", body: "Heavy?", quote: "rain", replies: [] }];

    const polled = await pollInclusions("Book", view, always);
    expect(polled).toEqual({ count: 2, changed: true, commentsChanged: true });
    const [rainNow, sunNow] = inclusionsOf(view.state);
    expect(sunNow).toBe(sun); // kept as it was: the same object
    expect(rainNow.stamp).not.toBe(rain.stamp);
    expect(rainNow.text).toBe("The rain had stopped. She went home.");
    expect(rainNow.comments.map((c) => [c.body, c.ranges])).toEqual([["Heavy?", [[4, 8]]]]);
    expect(memory.calls("get_inclusions")[1]).toEqual({ id: "Book", held: [rain.stamp, sun.stamp] });

    // Only its text changes after that: shown, but the Comments panel isn't redrawn.
    memory.vault.texts.Rain = "The rain had stopped. She went home at last.";
    expect(await pollInclusions("Book", view, always)).toEqual({ count: 2, changed: true, commentsChanged: false });
  });

  it("dispatches nothing once typing has moved the Inclusions to where Rust finds them too", async () => {
    book();
    const view = editor();
    await pollInclusions("Book", view, always);
    view.state = view.state.update({ changes: [{ from: 0, insert: "Short " }, { from: view.state.doc.length - 1, insert: "Between.\n" }] }).state;
    memory.vault.texts.Book = view.state.doc.toString();
    expect(inclusionsOf(view.state).map((v) => v.at)).toEqual([15, 26]);
    expect(await pollInclusions("Book", view, always)).toEqual({ count: 2, changed: false, commentsChanged: false });
    expect(view.dispatch).toHaveBeenCalledTimes(1);
    expect(memory.calls("get_inclusions")[1].held).toEqual(inclusionsOf(view.state).map((v) => v.stamp));
  });

  it("leaves what's shown alone if the text changed while it asked", async () => {
    book();
    const view = editor();
    let typed = false;
    const polled = await pollInclusions("Book", view, () => {
      typed = true;
      return false;
    });
    expect(typed).toBe(true);
    expect(polled).toEqual({ count: 2, changed: false, commentsChanged: false });
    expect(view.dispatch).not.toHaveBeenCalled();
  });
});
