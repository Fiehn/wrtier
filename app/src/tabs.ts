// Tabs: the Works open in the app, and the Style library files. Each has its own editor (so a
// tab in the background still takes in changes from other Devices) and its own undo; one is
// shown at a time.

import { Compartment, EditorState, Transaction, type Text } from "@codemirror/state";
import { EditorView, dropCursor, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type ViewUpdate } from "@codemirror/view";
import { history, historyKeymap, standardKeymap } from "@codemirror/commands";
import { LibraryFile, fromDisk, libraryId } from "./libraryfile";
import { storyElements, type ElementInfo } from "./elements";
import { changingParagraphs, paragraphSettingEffects, proseOf } from "./paragraphview";
import { WorkSync } from "./sync";
import { backend } from "./backend";
import type { Layout } from "./bindings/Layout";
import type { OpenedWork } from "./bindings/OpenedWork";
import type { WorkState } from "./bindings/WorkState";
import { formattedView } from "./formatted";
import { typstColouring } from "./colouring";
import { toggleMarkup } from "./shortcuts";
import { dragToMove } from "./dragging";
import { completions } from "./completion";
import { commentClasses, commentHighlights, pendingRange, rangesOf, setHighlights, setPending, type CommentOptions } from "./comments";
import type { CommentOp, HistoryOp, ImageOp } from "./sync";
import type { CommentHighlight } from "./bindings/CommentHighlight";
import { imageWidgets, pictureDrops, pictures, type Pictures } from "./images";
import { bindings, COMMANDS, withKey, type CommandId } from "./keys";
import { chaptersIn, wordsWithoutTitles, type IncludedEntry, type MoveOp } from "./chapters";
import { readProse, type Prose } from "./prose";
import { sessionTints, setTints } from "./sessiontints";
import { makesMarks, modExtensions, type Mod, type ModContext } from "./mods";
import { dismissKey, marks, openCardAt, openCardAtCursor, setDismissed, stepMark, type Mark, type MarkCounts } from "./marks";
import { INCLUSION, includedSelection, inclusions, inclusionsOf, placeInclusion, rawInclusions, readerOf, setInclusions, workDrops, type Reader } from "./inclusions";
import type { InclusionView } from "./bindings/InclusionView";
import { findExtension } from "./find";

/** A Style library file to open in a tab. */
export type OpenedLibraryFile = { path: string; title: string; text: string };

/** What the rest of the page does for the tabs. */
export type TabEvents = {
  /** The tabs changed (opened, closed, renamed, another in front): worth remembering. */
  changed(): void;
  error(message: string): void;
  /** Asks the Author for a name; null if they cancelled. */
  askName(question: string, initial: string): Promise<string | null>;
  /** A Work's text changed in its editor (typed, or taken in from elsewhere). */
  edited(id: string): void;
  /** A typing burst in a Work was recorded as a Change. */
  committed(id: string): void;
  /** The cursor moved, or the text around it changed (UTF-16 position). */
  cursor(id: string, at: number): void;
  /** A Work's tab closed, or it now goes by another ID. */
  closed(id: string): void;
  /** A Work's tab now goes by another ID (renamed or moved, here or on another Device). */
  renamed(from: string, to: string): void;
  /** Right-click on a Work's tab: its menu, at (x, y). */
  tabMenu(id: string, x: number, y: number): void;
  /** "Add it?" was clicked on a Story element the Work doesn't have yet. */
  addElement(id: string, name: string): void;
  /** Highlighted text was clicked: these Comments (by ID) are on it. */
  openComments(id: string, comments: string[]): void;
  /** A Work's Comments, as they are now (after anything changed them). */
  highlights(id: string, highlights: CommentHighlight[]): void;
  /** Its key (Ctrl+Shift+M at first), or "Add Comment" in the menu: a new Comment on the selection or the word at the cursor. */
  addComment(id: string): void;
  /** Its key (Ctrl+Alt+F at first), or "Insert footnote" in the menu. */
  footnote(id: string): void;
  /** Its key (Ctrl+Alt+I at first), or "Insert Image…": a picture file to add at the cursor. */
  insertImage(id: string): void;
  /** Picture files dragged from the system were dropped at `pos` in the text of the Work `id`. */
  dropPictures(id: string, files: File[], pos: number): void;
  /** An Annotation's number clicked in an Inclusion (at `at`): its own Work's (`owner`) Annotation `annotation`. */
  annotation(id: string, at: number, annotation: string, owner: string): void;
  /** Right-click inside a selection: the app's own menu, at (x, y). */
  selectionMenu(id: string, x: number, y: number): void;
  /** Right-click with nothing selected there (the cursor is put at the click): what can be put
   *  there, at (x, y). `included`: in an Inclusion's text, where nothing can be. */
  cursorMenu(id: string, x: number, y: number, included: boolean): void;
  /** A long press selects text here (Android), and fires a right-click too: with nothing selected
   *  and no Mark there, it's left to the system. */
  longPressSelects: boolean;
  /** A Work's History grew (typing recorded, something taken in, a Revert...). */
  historyGrew(id: string): void;
  /** A Work's Preamble changed, by whatever route (the dialog, a Revert, a Sync...): how it's set up is read again. */
  preambleChanged(id: string): void;
  /** Its key (Ctrl+Shift+H at first): the History of the selection, or the paragraph. */
  textHistory(id: string): void;
  /** How many Merge notices the Work in front has (0 if it isn't a Work): "History (n)". */
  notices(count: number): void;
  /** "Go to" on an Inclusion: open the Work it includes (its ID). */
  openWork(id: string, at: number): void;
  /** A Work (its ID) dragged from the Vault browser was dropped at `pos` in the text of the Work `id`. */
  dropWork(id: string, work: string, pos: number): void;
  /** "Styles" on an Inclusion's bar: pick Styles for it only (it has `styles`), with a menu at (x, y). */
  inclusionStyles(id: string, at: number, styles: string[], x: number, y: number): void;
  /** "Stop checking this rule in this Work" on a Mark's card. */
  stopRule(id: string, mark: Mark): void;
  /** How many Marks of each kind the Work's editor shows now. */
  markCounts(id: string, counts: MarkCounts): void;
  /** The Marks the Work's editor shows changed (the Marks panel follows). */
  marksChanged(id: string): void;
  /** A Mod's command's key, while writing in a Work: it runs it, or offers to add the Mod. */
  modCommand(id: string, command: CommandId): boolean;
};

const historyCompartment = new Compartment();
/** The Formatted view, or the Raw view's Typst colouring. */
const viewCompartment = new Compartment();
/** What goes in it: in the Raw view, Inclusions are their one `#inclusion(…)` line too. (The Reading panel's too.) */
export const viewExtension = (formatted: boolean) => (formatted ? [formattedView(), imageWidgets()] : [typstColouring(false), rawInclusions.of(true)]);
/** Line numbers and the shaded cursor line (settings). */
const linesCompartment = new Compartment();
/** The Story elements the Work has (from its Preamble and the Style library). */
const elementsCompartment = new Compartment();
/** Which Comment highlights are painted (a setting, and "Show resolved"). */
const commentsCompartment = new Compartment();
/** The editor's commands on the keys the Author gave them. */
const keysCompartment = new Compartment();
/** What the Work's Mods add to its editor (those in use on this Device). */
const modsCompartment = new Compartment();
/** The Work's Images' pictures, for the Formatted view (images.ts). */
const picturesCompartment = new Compartment();

export type EditorOptions = { lineNumbers: boolean; highlightLine: boolean };

function lineExtensions(options: EditorOptions) {
  return [
    options.lineNumbers ? [lineNumbers(), options.highlightLine ? highlightActiveLineGutter() : []] : [],
    options.highlightLine ? highlightActiveLine() : [],
  ];
}

/** One open Work, or one Style library file. */
class Tab {
  readonly view: EditorView;
  /** Keeps a Work in step with its History; a library file has none. */
  private readonly worksSync: WorkSync | null = null;
  /** A library file, saved to disk as it is. */
  readonly file: LibraryFile | null = null;
  readonly pane: HTMLElement;
  readonly label: HTMLElement;
  /** The last word from Rust about it, and a line to show at its top (recovered, took in…). */
  state: WorkState | null = null;
  notice: string | null;
  /** Its Comments, as Rust last gave them. */
  highlights: CommentHighlight[] = [];
  /** The Mods in use in it on this Device, and what they were told (their IDs, its language and the settings), as last set. */
  mods = "";
  /** Does it (maybe) have Inclusions? Then they're asked for again now and then, to stay live. */
  hasInclusions = false;
  private fetchingInclusions = false;
  /**
   * A passing tab (Find in Vault opened it, its name in italics): the next Work opened that way
   * takes its place. It becomes an ordinary tab once typed in, or its name is double-clicked.
   */
  passing = false;

  setPassing(on: boolean) {
    this.passing = on;
    this.label.classList.toggle("passing", on);
    const name = this.label.querySelector<HTMLElement>(".tab-name")!;
    name.title = on ? `${this.id}: just passing (double-click to keep it open)` : this.id;
  }

  /**
   * Asks Rust for the Inclusions as they are now (the included Works may have changed in other
   * tabs, or on other Devices), once everything typed has reached it, so positions fit.
   */
  async refreshInclusions(events: TabEvents) {
    if (!this.isWork || !this.hasInclusions || this.fetchingInclusions) return;
    this.fetchingInclusions = true;
    try {
      await this.sync.idle();
      const asked = this.view.state.doc;
      const views = await backend.get_inclusions({ id: this.sync.id });
      this.hasInclusions = views.length > 0 || this.view.state.doc.toString().includes(INCLUSION);
      // Typed meanwhile (or patched from Rust): they're asked for again next time rather than
      // put in the wrong place. (The answer can come after a later edit's: it runs off the main thread.)
      if (this.sync.isIdle() && this.view.state.doc === asked) {
        const before = inclusionsOf(this.view.state);
        const comments = (list: InclusionView[]) => JSON.stringify(list.map((v) => v.comments));
        const commentsChanged = comments(before) !== comments(views);
        const changed = JSON.stringify(before) !== JSON.stringify(views);
        this.view.dispatch({ effects: setInclusions.of(views) });
        // Only when something changed (this is asked every 2 s): the counts, Chapter list and
        // Page preview follow.
        if (changed) events.edited(this.sync.id);
        // The Comments panel lists their Comments (redrawn only when they change: a redraw
        // would take the focus from a Reply being written).
        if (commentsChanged) events.highlights(this.sync.id, this.highlights);
      }
    } catch (e) {
      events.error(String(e));
    } finally {
      this.fetchingInclusions = false;
    }
  }

  /**
   * Puts an Inclusion of `work` (its ID in the Vault), or of its Chapter starting at `chapter`,
   * on a line of its own at the cursor (or near `near`).
   */
  include(work: string, chapter: number | null, events: TabEvents, near?: number) {
    const { state } = this.view;
    const place = placeInclusion(state.doc, near ?? state.selection.main.head);
    this.view.dispatch({
      changes: { from: place.from, insert: place.insert },
      selection: { anchor: place.at + 1 },
      userEvent: "input.paste",
      scrollIntoView: true,
    });
    this.sync.include(place.at, work, chapter);
    this.hasInclusions = true;
    void this.refreshInclusions(events);
  }

  /** A Work's sync (only Work tabs have one). */
  get sync(): WorkSync {
    if (!this.worksSync) throw new Error(`${this.id} isn't a Work.`);
    return this.worksSync;
  }

  get isWork() {
    return this.worksSync !== null;
  }

  get id(): string {
    return this.worksSync?.id ?? this.file!.id;
  }

  /** Resolves once everything typed has reached Rust (a Work) or the disk (a library file). */
  idle(): Promise<void> {
    return this.worksSync ? this.worksSync.idle() : this.file!.flush();
  }

  constructor(content: OpenedWork | OpenedLibraryFile, tabs: Tabs) {
    this.notice = "path" in content
      ? `Style library: ${content.path}. Saved as you type, and used by every Work that has it.`
      : content.notice;
    this.pane = document.createElement("div");
    this.pane.className = "pane";
    this.pane.hidden = true;
    const editor = document.createElement("div");
    editor.className = "editor";
    this.pane.append(editor);
    tabs.panes.append(this.pane);

    this.label = document.createElement("div");
    this.label.className = "tab";
    const name = document.createElement("button");
    name.type = "button";
    name.className = "tab-name";
    name.addEventListener("click", () => void tabs.activate(this.id));
    name.addEventListener("dblclick", () => this.setPassing(false));
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.title = withKey("Close", "closeTab");
    close.textContent = "×";
    close.addEventListener("click", () => void tabs.close(this.id));
    this.label.append(name, close);
    tabs.bar.append(this.label);

    if ("path" in content) {
      // A library file: Typst in the Raw view, coloured whole, with the editor's own undo.
      this.label.classList.add("library");
      this.file = new LibraryFile(content.path, (message) => tabs.events.error(message));
      this.view = new EditorView({
        parent: editor,
        state: EditorState.create({
          doc: content.text,
          extensions: [
            EditorView.lineWrapping,
            history(),
            keymap.of([...historyKeymap, ...standardKeymap]),
            linesCompartment.of(lineExtensions(tabs.options)),
            typstColouring(true),
            findExtension(),
            EditorView.updateListener.of((update) => {
              if (update.transactions.some((tr) => tr.docChanged && !tr.annotation(fromDisk))) this.file!.edited();
            }),
          ],
        }),
      });
      this.file.view = this.view;
      this.setLabel(content.path, content.title);
      return;
    }
    const work = content;

    this.view = new EditorView({
      parent: editor,
      state: EditorState.create({
        doc: work.text,
        extensions: [
          EditorView.lineWrapping,
          historyCompartment.of(history()),
          keysCompartment.of(this.editorKeys(tabs)),
          // Only the basics: no shortcuts that move lines, which would bypass Moves.
          keymap.of(standardKeymap),
          dropCursor(),
          // A Work dragged in from the Vault browser is included where it's dropped.
          workDrops((work, pos) => tabs.events.dropWork(this.id, work, pos)),
          // A picture file dragged in from the system is added as an Image there (ADR 0021).
          pictureDrops((files, pos) => tabs.events.dropPictures(this.id, files, pos)),
          picturesCompartment.of(pictures({ known: false, byName: new Map() })),
          dragToMove(),
          completions({ work: () => this.sync.id, settled: () => this.sync.idle() }),
          elementsCompartment.of(storyElements([])),
          changingParagraphs(false),
          viewCompartment.of(viewExtension(tabs.formatted)),
          linesCompartment.of(lineExtensions(tabs.options)),
          commentHighlights(() => tabs.commentOptions, (ids) => tabs.events.openComments(this.id, ids)),
          commentsCompartment.of(commentClasses(tabs.commentOptions)),
          sessionTints(),
          inclusions(),
          findExtension(),
          marks({
            dismiss: (mark) => this.sync.dismiss(mark.from, mark.to, dismissKey(mark)),
            stopRule: (mark) => tabs.events.stopRule(this.sync.id, mark),
            counted: (counts) => tabs.events.markCounts(this.sync.id, counts),
            changed: () => tabs.events.marksChanged(this.sync.id),
          }),
          modsCompartment.of([]),
          EditorView.updateListener.of((update) => {
            for (const tr of update.transactions) this.sync.track(tr);
            tabs.updated(this.sync.id, update);
            // Written in by the Author (not a merge or a change from elsewhere): it stays open.
            if (this.passing && update.transactions.some((tr) => tr.docChanged && tr.annotation(Transaction.userEvent) !== undefined)) {
              this.setPassing(false);
            }
            if (update.docChanged) tabs.events.edited(this.sync.id);
            if (update.docChanged || update.selectionSet) tabs.events.cursor(this.sync.id, update.state.selection.main.head);
          }),
        ],
      }),
    });
    this.worksSync = new WorkSync(work.id, this.view, {
      state: (state) => {
        this.state = state;
        if (state.tookIn) this.notice = state.tookIn;
        tabs.heard(this, state);
      },
      burstClosed: () => {
        this.view.dispatch({ effects: historyCompartment.reconfigure([]) });
        this.view.dispatch({ effects: historyCompartment.reconfigure(history()) });
        tabs.events.committed(this.sync.id);
      },
      highlights: (highlights) => {
        this.highlights = highlights;
        this.view.dispatch({ effects: setHighlights.of(highlights) });
        tabs.events.highlights(this.id, highlights);
      },
      tints: (tints) => this.view.dispatch({ effects: setTints.of(tints) }),
      dismissed: (dismissed) => this.view.dispatch({ effects: setDismissed.of(dismissed) }),
      grew: () => {
        tabs.events.historyGrew(this.id);
        void this.refreshInclusions(tabs.events);
      },
      preambleChanged: () => tabs.events.preambleChanged(this.sync.id),
      error: (message) => tabs.events.error(message),
    });
    this.hasInclusions = work.text.includes(INCLUSION);
    void this.refreshInclusions(tabs.events);
    this.pane.addEventListener("wrtier-open-work", (e) => {
      const { work, at } = (e as CustomEvent<{ work: string; at: number }>).detail;
      tabs.events.openWork(work, at);
    });
    this.rename(work.id, work.name);
    this.label.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      tabs.events.tabMenu(this.id, e.clientX, e.clientY);
    });
    this.sync.requestHighlights();
    this.sync.setTinting(tabs.tinting);

    // Right-click is always the app's, never the system's (spelling is the Spellchecker's Marks,
    // GLOSSARY.md). Inside a selection: what can be done with it (Add Comment, Cut, Copy, Paste).
    // Anywhere else the cursor goes there first; then on a Mark its card opens, as a click opens
    // it, and elsewhere a menu of what can be put there (Insert Image, Paste, Undo…).
    // Where a long press selects text (Android), with nothing selected and no Mark it's left to
    // the system (`longPressSelects`).
    this.view.contentDOM.addEventListener("contextmenu", (e) => {
      // An Inclusion's text (ADR 0015) can't be changed here: a selection in it can be commented
      // on, and without one only the Work as a whole.
      if ((e.target as Element).closest(".cm-inclusion") !== null) {
        const selected = includedSelection(this.view) !== null;
        if (tabs.events.longPressSelects && !selected) return;
        e.preventDefault();
        if (selected) tabs.events.selectionMenu(this.id, e.clientX, e.clientY);
        else tabs.events.cursorMenu(this.id, e.clientX, e.clientY, true);
        return;
      }
      const selection = this.view.state.selection.main;
      const pos = this.view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos !== null && !selection.empty && pos >= selection.from && pos <= selection.to) {
        e.preventDefault();
        tabs.events.selectionMenu(this.id, e.clientX, e.clientY);
        return;
      }
      if (pos !== null && openCardAt(this.view, pos)) {
        e.preventDefault();
        this.view.focus();
        return;
      }
      if (tabs.events.longPressSelects) return;
      e.preventDefault();
      this.view.focus();
      if (pos !== null) this.view.dispatch({ selection: { anchor: pos } });
      tabs.events.cursorMenu(this.id, e.clientX, e.clientY, false);
    });
    this.pane.addEventListener("wrtier-open-comments", (e) => tabs.events.openComments(this.id, (e as CustomEvent<string[]>).detail));
    this.pane.addEventListener("wrtier-add-comment", () => tabs.events.addComment(this.id));
    // Insert footnote's key on included text: an Annotation on it.
    this.pane.addEventListener("wrtier-annotate", () => tabs.events.footnote(this.id));
    this.pane.addEventListener("wrtier-annotation", (e) => {
      const { at, id, owner } = (e as CustomEvent<{ at: number; id: string; owner: string }>).detail;
      tabs.events.annotation(this.id, at, id, owner);
    });
    this.pane.addEventListener("wrtier-inclusion-styles", (e) => {
      const { at, styles, x, y } = (e as CustomEvent<{ at: number; styles: string[]; x: number; y: number }>).detail;
      tabs.events.inclusionStyles(this.id, at, styles, x, y);
    });
    // The note about a new Chapter after an Inclusion: include it too (just after), or dismiss.
    this.pane.addEventListener("wrtier-split", (e) => {
      const { at, work, chapter } = (e as CustomEvent<{ at: number; work: string | null; chapter: number | null }>).detail;
      if (work && chapter !== null) this.include(work, chapter, tabs.events, at + 1);
      void (async () => {
        try {
          await this.sync.idle();
          await backend.settle_split({ id: this.sync.id, at });
          await this.refreshInclusions(tabs.events);
        } catch (err) {
          tabs.events.error(String(err));
        }
      })();
    });
    this.pane.addEventListener("wrtier-add-element", (e) => tabs.events.addElement(this.id, (e as CustomEvent<string>).detail));

    // A click anywhere in the writing area (the margins beside the text, the space below it)
    // puts the cursor in the text, at the nearest place.
    this.pane.addEventListener("mousedown", (e) => {
      // (Not on a tooltip: a Mark's card has buttons of its own.)
      if (e.button !== 0 || (e.target as Element).closest(".cm-content, .cm-gutters, .cm-tooltip")) return;
      e.preventDefault();
      const box = this.view.contentDOM.getBoundingClientRect();
      const x = Math.min(Math.max(e.clientX, box.left + 1), box.right - 1);
      const pos = this.view.posAtCoords({ x, y: e.clientY }, false);
      this.view.focus();
      this.view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    });
  }

  /**
   * What the editor's commands do in this tab: on their keys (keys.ts), and the phone's toolbar.
   * Undo and redo: the sync decides between the editor's own undo (inside a draft) and the History's.
   */
  commands(tabs: Tabs): Partial<Record<CommandId, () => boolean>> {
    const run: Partial<Record<CommandId, () => boolean>> = {
      undo: () => this.sync.undo(),
      redo: () => this.sync.redo(),
      redoAlt: () => this.sync.redo(),
      strong: () => toggleMarkup("strong")(this.view),
      emph: () => toggleMarkup("emph")(this.view),
      addComment: () => {
        tabs.events.addComment(this.id);
        return true;
      },
      footnote: () => {
        tabs.events.footnote(this.id);
        return true;
      },
      insertImage: () => {
        tabs.events.insertImage(this.id);
        return true;
      },
      textHistory: () => {
        tabs.events.textHistory(this.id);
        return true;
      },
      markCard: () => openCardAtCursor(this.view),
      nextMark: () => stepMark(this.view, 1),
      previousMark: () => stepMark(this.view, -1),
    };
    // A Mod's commands are on their keys in every Work: one without the Mod offers to add it.
    for (const command of COMMANDS) {
      if (command.mod) run[command.id] = () => tabs.events.modCommand(this.id, command.id);
    }
    return run;
  }

  /** The editor's commands on the keys the Author gave them (keys.ts). */
  editorKeys(tabs: Tabs) {
    const run = this.commands(tabs);
    const keys = bindings();
    return keymap.of(Object.entries(run).flatMap(([command, action]) => {
      const key = keys[command as CommandId];
      return key ? [{ key, run: action, preventDefault: true }] : [];
    }));
  }

  rename(id: string, name: string) {
    this.sync.id = id;
    this.setLabel(id, name);
  }

  /** A library file's new title (the name shown; its path stays). */
  retitle(title: string) {
    if (this.file) this.setLabel(this.file.path, title);
  }

  private setLabel(title: string, name: string) {
    const button = this.label.querySelector(".tab-name") as HTMLElement;
    button.textContent = name;
    button.title = title;
  }

  get name() {
    return (this.label.querySelector(".tab-name") as HTMLElement).textContent ?? "";
  }

  destroy() {
    this.view.destroy();
    this.pane.remove();
    this.label.remove();
  }
}

export class Tabs {
  private open: Tab[] = [];
  private front: Tab | null = null;
  /** The Formatted view (markup hidden except at the cursor), or the Raw view. */
  formatted = true;

  /** Line numbers and the shaded cursor line, for every tab. */
  options: EditorOptions = { lineNumbers: false, highlightLine: false };

  setOptions(options: EditorOptions) {
    this.options = options;
    for (const tab of this.open) {
      tab.view.dispatch({ effects: linesCompartment.reconfigure(lineExtensions(options)) });
    }
  }

  /** Which Comment highlights are painted, in every Work. */
  commentOptions: CommentOptions = { highlights: true, resolved: false };

  /** "Colour text by Session" (Device state, off by default): every open Work follows it. */
  tinting = false;

  setTinting(on: boolean) {
    this.tinting = on;
    for (const tab of this.open) if (tab.isWork) tab.sync.setTinting(on);
  }

  setCommentOptions(options: CommentOptions) {
    this.commentOptions = options;
    for (const tab of this.open) {
      if (tab.isWork) tab.view.dispatch({ effects: commentsCompartment.reconfigure(commentClasses(options)) });
    }
  }

  // ---- Comments ----

  /** A Work's Comments, as Rust last gave them. */
  highlightsOf(id: string): CommentHighlight[] {
    return this.find(id)?.highlights ?? [];
  }

  /**
   * "History of this text": the selection in a Work (or the paragraph the cursor is in) is
   * what its History tab narrows to. A short quote of it, or null if there's no text there.
   */
  async stretch(id: string): Promise<string | null> {
    const tab = this.find(id);
    if (!tab?.isWork) return null;
    const { from, to } = tab.view.state.selection.main;
    return tab.sync.stretch(from, to);
  }

  /** Reverts, restores or returns to a Milestone in a Work, in order with its typing. */
  history(id: string, op: HistoryOp) {
    const tab = this.find(id);
    if (tab?.isWork) tab.sync.history(op);
  }

  /** Changes one of a Work's Images, in order with its typing (ADR 0021). */
  image(id: string, op: ImageOp) {
    const tab = this.find(id);
    if (tab?.isWork) tab.sync.history(op);
  }

  /** The pictures a Work's Formatted view shows for its Images. */
  setPictures(id: string, value: Pictures) {
    const tab = this.find(id);
    if (tab?.isWork) tab.view.dispatch({ effects: picturesCompartment.reconfigure(pictures(value)) });
  }

  /** Does something to a Work's Comments, in order with its typing. */
  comment(id: string, op: CommentOp) {
    const tab = this.find(id);
    if (tab?.isWork) tab.sync.comment(op);
  }

  /** What a new Comment would be on: the selection, or else the word at the cursor. */
  commentTarget(id: string): { from: number; to: number } | null {
    const tab = this.find(id);
    if (!tab?.isWork) return null;
    const { state } = tab.view;
    const selection = state.selection.main;
    if (!selection.empty) return { from: selection.from, to: selection.to };
    const word = state.wordAt(selection.head);
    return word ? { from: word.from, to: word.to } : null;
  }

  /** Outlines the text a new Comment will be on (null: no longer). */
  setPending(id: string, range: { from: number; to: number } | null) {
    const tab = this.find(id);
    if (tab?.isWork) tab.view.dispatch({ effects: setPending.of(range) });
  }

  /** Where the new Comment's text is now, if it's still there. */
  pendingRange(id: string): { from: number; to: number } | null {
    const tab = this.find(id);
    return tab?.isWork ? pendingRange(tab.view) : null;
  }

  /** Selects part `part` of a Comment's text (a Move may have split it). Returns how many parts it has. */
  showComment(id: string, comment: string, part: number): number {
    const tab = this.find(id);
    if (!tab?.isWork) return 0;
    const ranges = rangesOf(tab.view, comment);
    if (ranges.length === 0) return 0;
    const [from, to] = ranges[part % ranges.length];
    tab.view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
    tab.view.focus(); // the selection only shows in a focused editor
    return ranges.length;
  }

  /**
   * Selects some characters of a Work by their identity (a History snippet was clicked):
   * where they are now, asked through its queue. False if they aren't shown any more.
   */
  async locateText(id: string, first: string, last: string | null): Promise<boolean> {
    const tab = this.find(id);
    if (!tab?.isWork) return false;
    const range = await tab.sync.locate(first, last);
    if (!range) return false;
    const length = tab.view.state.doc.length;
    tab.view.dispatch({ selection: { anchor: Math.min(range[0], length), head: Math.min(range[1], length) }, scrollIntoView: true });
    tab.view.focus(); // the selection only shows in a focused editor
    return true;
  }

  /** The editor of a Work (for the selection menu's Cut, Copy and Paste). */
  viewOf(id: string): EditorView | null {
    const tab = this.find(id);
    return tab?.isWork ? tab.view : null;
  }

  /** The keys changed (keys.ts): every editor and tab label follows. */
  keysChanged() {
    for (const tab of this.open) {
      (tab.label.querySelector(".tab-close") as HTMLElement).title = withKey("Close", "closeTab");
      if (tab.isWork) tab.view.dispatch({ effects: keysCompartment.reconfigure(tab.editorKeys(this)) });
    }
  }

  /** The text selected in a Work ("" if nothing is; null if it isn't open). */
  selectedText(id: string): string | null {
    const tab = this.find(id);
    if (!tab?.isWork) return null;
    const { from, to } = tab.view.state.selection.main;
    return tab.view.state.sliceDoc(from, to);
  }

  /** A Work's text as a reader sees it, with its Inclusions' text in their place: what the counts count. Null if it isn't open. */
  readerOf(id: string): Reader | null {
    const tab = this.find(id);
    return tab?.isWork ? readerOf(tab.view.state) : null;
  }

  /** Where a Work's selection is (null if it isn't open). */
  selectionOf(id: string): { from: number; to: number } | null {
    const tab = this.find(id);
    if (!tab?.isWork) return null;
    const { from, to } = tab.view.state.selection.main;
    return { from, to };
  }

  /** A Work's text as it reads (prose.ts), for the Chapter list's counts. Null if it isn't open. */
  proseOf(id: string): Prose | null {
    const tab = this.find(id);
    return tab?.isWork ? proseOf(tab.view.state) : null;
  }

  /**
   * A Work's Inclusions as the Chapter list shows them: an included Chapter under its own title
   * (its words not counting its title), a whole Work under its name.
   */
  includedOf(id: string): IncludedEntry[] {
    const tab = this.find(id);
    if (!tab?.isWork) return [];
    return inclusionsOf(tab.view.state).filter((v) => !v.missing).map((v) => {
      const prose = readProse(v.text, v.paragraphs ?? "blank");
      const title = v.whole ? v.label : v.label.slice(v.label.indexOf(": ") + 2);
      // A whole Work's own Chapters go under it, a level down.
      const chapters = v.whole ? chaptersIn(v.text, prose).filter((i) => i.kind === "chapter").map((i) => ({ title: i.title, words: i.words })) : undefined;
      return { at: v.at, title, words: wordsWithoutTitles(v.text, prose), ...(chapters?.length ? { chapters } : {}) };
    });
  }

  /**
   * Text selected inside one of a Work's Inclusions, if that's where the selection is: the
   * Inclusion's character, the selection in its text, and what it includes.
   */
  includedSelectionOf(id: string): { at: number; from: number; to: number; quote: string; label: string; work: string | null } | null {
    const tab = this.find(id);
    if (!tab?.isWork) return null;
    const picked = includedSelection(tab.view);
    const v = picked && inclusionsOf(tab.view.state).find((i) => i.at === picked.at);
    return picked && v ? { ...picked, label: v.label, work: v.work } : null;
  }

  /** The Comments shown on a Work's Inclusions, by the Work they belong to. */
  includedHighlightsOf(id: string): { work: string; label: string; highlights: CommentHighlight[] }[] {
    const tab = this.find(id);
    if (!tab?.isWork) return [];
    return inclusionsOf(tab.view.state)
      .filter((v) => v.work && v.comments.length > 0)
      .map((v) => ({ work: v.work!, label: v.label, highlights: v.comments }));
  }

  /** Asks the Work in front for its Inclusions again now (a Comment on one changed). */
  refreshInclusionsOf(id: string) {
    const tab = this.find(id);
    if (tab?.isWork) void tab.refreshInclusions(this.events);
  }

  /** Puts an Inclusion of `work` (or its Chapter at `chapter`) at the cursor in the Work `id`, or near `near`. */
  include(id: string, work: string, chapter: number | null, near?: number) {
    const tab = this.find(id);
    if (!tab?.isWork) return;
    tab.include(work, chapter, this.events, near);
    if (near !== undefined) tab.view.focus(); // dropped in: the writing goes on there
  }

  /** The Work in front asks for its Inclusions again, so they follow the Works they include. */
  refreshInclusions() {
    if (this.front?.isWork) void this.front.refreshInclusions(this.events);
  }

  /** A Work's text as its editor has it now (null if it isn't open). */
  textOf(id: string): string | null {
    const tab = this.find(id);
    return tab?.isWork ? tab.view.state.doc.toString() : null;
  }

  /**
   * Moves text in a Work, as Moves (each in the text the ones before it left), so it keeps its
   * History and Comments; then puts the cursor at `cursor` (in the text after them) and shows it.
   */
  moveText(id: string, moves: MoveOp[], cursor: number) {
    const tab = this.find(id);
    if (!tab?.isWork || moves.length === 0) return;
    const { view } = tab;
    for (const m of moves) {
      const changes = view.state.changes([{ from: m.from, to: m.to }, { from: m.at, insert: view.state.sliceDoc(m.from, m.to) }]);
      view.dispatch({ changes, userEvent: "move.drop" }); // one Move each, as when dragging text
    }
    view.dispatch({ selection: { anchor: Math.min(cursor, view.state.doc.length) }, scrollIntoView: true });
    view.focus();
  }

  /** The Mods in use in a Work on this Device changed, or what they're told (its language, the settings): its editor follows. */
  setMods(id: string, mods: Mod[], ctx: ModContext) {
    const tab = this.find(id);
    if (!tab?.isWork) return;
    const key = JSON.stringify([mods.map((m) => m.id), ctx.language, ctx.settings.vault, ctx.settings.work]);
    if (key === tab.mods) return;
    tab.mods = key;
    tab.view.dispatch({ effects: modsCompartment.reconfigure(modExtensions(mods, ctx)) });
    tab.sync.setMarking(makesMarks(mods));
  }

  /** Forgets what every Work's Mods were last told, so the next `setMods` sets them up again (a Dictionary changed). */
  forgetMods() {
    for (const tab of this.open) tab.mods = "";
  }

  /** Asks the Vault again where a Work's Dismissed Marks are (some were shown again). */
  requestDismissed(id: string) {
    const tab = this.find(id);
    if (tab?.isWork) tab.sync.requestDismissed();
  }

  /** Goes to the next Mark of one kind in the Work in front (clicking a count). */
  stepMark(id: string, level: Mark["level"]) {
    const tab = this.find(id);
    if (tab?.isWork) stepMark(tab.view, 1, level);
  }

  /** Every open Work asks for its highlights again (a Reviewer's name or colour changed). */
  refreshHighlights() {
    for (const tab of this.open) if (tab.isWork) tab.sync.requestHighlights();
  }

  /** Switches every tab between the Formatted and the Raw view. */
  setFormatted(on: boolean) {
    this.formatted = on;
    for (const tab of this.open) {
      if (tab.isWork) tab.view.dispatch({ effects: viewCompartment.reconfigure(viewExtension(on)) });
    }
  }

  /** Who follows every change in the Works' editors (the Reading panel mirrors one). */
  private watchers: ((id: string, update: ViewUpdate) => void)[] = [];

  /** Follows every change in the Works' editors (typing, and what Rust sends). */
  watch(watcher: (id: string, update: ViewUpdate) => void) {
    this.watchers.push(watcher);
  }

  /** A Work's editor changed. */
  updated(id: string, update: ViewUpdate) {
    for (const watcher of this.watchers) watcher(id, update);
  }

  constructor(
    readonly bar: HTMLElement,
    readonly panes: HTMLElement,
    /** Where the active tab's lines go: what was recovered or taken in, and problems. */
    private lines: { notice: HTMLElement; status: HTMLElement; moved: HTMLElement; style: HTMLElement },
    readonly events: TabEvents,
  ) {}

  get active(): string | null {
    return this.front?.id ?? null;
  }

  /** The tab in front's name, as its tab shows it. */
  get activeName(): string | null {
    return this.front?.name ?? null;
  }

  has(id: string) {
    return this.open.some((tab) => tab.id === id);
  }

  private find(id: string) {
    return this.open.find((tab) => tab.id === id);
  }

  /** The editor in front, and its Work's ID (null for a Style library file): what Find and replace works in. */
  frontEditor(): { view: EditorView; work: string | null } | null {
    if (!this.front) return null;
    return { view: this.front.view, work: this.front.isWork ? this.front.id : null };
  }

  /** Runs an editor command in the tab in front, as its key would (the phone's toolbar). */
  runCommand(command: CommandId): boolean {
    const run = this.front?.commands(this)[command];
    return run ? run() : false;
  }

  /** Shows an opened Work in a new tab (or the tab it already has). `cursor`: where to put it. */
  async add(work: OpenedWork, cursor?: number) {
    let tab = this.find(work.id);
    if (!tab) {
      tab = new Tab(work, this);
      this.open.push(tab);
      if (cursor !== undefined) {
        const anchor = Math.min(cursor, tab.view.state.doc.length);
        // (Rust hears of it as a cursor move, which changes nothing: no burst is open yet.)
        tab.view.dispatch({ selection: { anchor }, scrollIntoView: true });
      }
    }
    await this.activate(work.id);
  }

  /**
   * Shows a Work opened by Find in Vault in a passing tab: in place of the one there is (which
   * closes), or a new one. A Work already open keeps its own tab.
   */
  async addPassing(work: OpenedWork, focus: boolean) {
    if (this.find(work.id)) return this.activate(work.id, focus);
    const old = this.open.find((t) => t.passing && t.isWork);
    const tab = new Tab(work, this);
    tab.setPassing(true);
    if (old) {
      old.label.before(tab.label);
      this.open.splice(this.open.indexOf(old), 0, tab);
    } else {
      this.open.push(tab);
    }
    await this.activate(work.id, focus);
    if (old) await this.close(old.id);
  }

  /** A passing tab becomes an ordinary one. */
  keep(id: string) {
    this.find(id)?.setPassing(false);
  }

  /** A Work's text as its open tab has it now (typing included, not copied), or null if it isn't open. */
  docOf(id: string): Text | null {
    const tab = this.find(id);
    return tab?.isWork ? tab.view.state.doc : null;
  }

  /** Brings a tab to the front (`focus`: and into its editor). The one that was there is left: its Text file catches up. */
  async activate(id: string, focus = true) {
    const tab = this.find(id);
    if (!tab || tab === this.front) {
      if (tab && focus) tab.view.focus();
      return;
    }
    const previous = this.front;
    this.front = tab;
    for (const t of this.open) {
      t.pane.hidden = t !== tab;
      t.label.classList.toggle("active", t === tab);
    }
    this.show(tab);
    if (focus) tab.view.focus();
    this.events.changed();
    if (previous) await this.leave(previous);
  }

  /** The Author left a Work for now (another tab, another window): its Text file catches up. */
  async leave(tab: Tab | null = this.front) {
    if (!tab) return;
    await tab.idle();
    if (!tab.isWork) return; // a library file: saved, nothing more
    try {
      const state = await backend.leave_work({ id: tab.sync.id });
      tab.state = state;
      if (tab === this.front) this.show(tab);
    } catch (e) {
      this.events.error(String(e));
    }
  }

  /** Closes a tab: everything typed reaches Rust, is saved, and the Text file is written. */
  async close(id: string, how: "close" | "discard" = "close") {
    const tab = this.find(id);
    if (!tab) return;
    await tab.idle();
    if (tab.isWork) {
      try {
        await (how === "close" ? backend.close_work : backend.discard_work)({ id: tab.sync.id });
      } catch (e) {
        this.events.error(String(e));
      }
    }
    const index = this.open.indexOf(tab);
    this.open.splice(index, 1);
    tab.destroy();
    this.events.closed(tab.id);
    if (tab === this.front) {
      this.front = null;
      const next = this.open[Math.min(index, this.open.length - 1)];
      if (next) await this.activate(next.id);
      else this.show(null);
    }
    this.events.changed();
  }

  async closeAll() {
    for (const tab of [...this.open]) await this.close(tab.id);
  }

  /** A Work was renamed (here, or on another Device and followed). */
  renamed(id: string, to: string) {
    const tab = this.find(id);
    if (!tab) return;
    tab.rename(to, to.split("/").pop() ?? to);
    this.events.closed(id);
    this.events.renamed(id, to);
    this.events.changed();
  }

  /** Where the cursor is in a Work (UTF-16). */
  cursorOf(id: string): number | null {
    return this.find(id)?.view.state.selection.main.head ?? null;
  }

  /** Resolves once everything typed in this Work has reached Rust. */
  async settled(id: string) {
    await this.find(id)?.idle();
  }

  /** Brings a Work to the front and selects a stretch of its text (UTF-16 positions); `focus`: into the editor. */
  async reveal(id: string, from: number, to: number, focus = true) {
    const tab = this.find(id);
    if (!tab) return;
    await this.activate(id, focus);
    const length = tab.view.state.doc.length;
    tab.view.dispatch({ selection: { anchor: Math.min(from, length), head: Math.min(to, length) }, scrollIntoView: true });
    if (focus) tab.view.focus();
  }

  /** What the timer said about a Work (Rust names it by the ID the tab had). */
  status(id: string, state: WorkState) {
    const tab = this.find(id);
    if (tab?.isWork) tab.sync.status(state);
  }

  /** The open Works (not library files). */
  get works(): string[] {
    return this.open.filter((t) => t.isWork).map((t) => t.id);
  }

  /** Tells a Work's editor which Story elements it has, and how they look. */
  setElements(id: string, elements: ElementInfo[]) {
    const tab = this.find(id);
    if (tab?.isWork) tab.view.dispatch({ effects: elementsCompartment.reconfigure(storyElements(elements)) });
  }

  /** Tells a Work's editor where its Paragraphs end (`atLine`: at every line ending). */
  setParagraphs(id: string, atLine: boolean) {
    const tab = this.find(id);
    if (!tab?.isWork) return;
    const effects = paragraphSettingEffects(tab.view.state, atLine);
    if (effects.length > 0) tab.view.dispatch({ effects });
  }

  /** Is the tab in front a Work's (not a library file's)? */
  get activeIsWork(): boolean {
    return this.front?.isWork ?? false;
  }

  /** Opens a Style library file in a tab (or brings its tab to the front). */
  async addLibrary(file: OpenedLibraryFile) {
    const tab = this.open.find((t) => t.file?.path === file.path) ?? new Tab(file, this);
    if (!this.open.includes(tab)) this.open.push(tab);
    await this.activate(tab.id);
  }

  /** The Style library changed on disk: open library files take it in. */
  /** A library file got a new title: its tab, if open, follows. */
  libraryRetitled(path: string, title: string) {
    this.find(libraryId(path))?.retitle(title);
  }

  async libraryChanged() {
    for (const tab of this.open) {
      if (!tab.file) continue;
      if (!(await tab.file.reload())) {
        tab.notice = `${tab.file.path} is no longer in the Style library (deleted or renamed elsewhere). What's here is saved again if you type in it.`;
        if (tab === this.front) this.show(tab);
      }
    }
  }

  /** A tab heard from Rust: follow a rename, and refresh what's shown if it's in front. */
  heard(tab: Tab, state: WorkState) {
    if (state.moved?.kind === "renamed") {
      const from = tab.name;
      this.renamed(tab.sync.id, state.moved.to);
      tab.notice = `${from} was renamed to ${state.moved.to} on another Device.`;
    }
    if (tab === this.front) this.show(tab);
  }

  /** The tabs and where each one's cursor is, for remembering (the Reading panel adds its own). */
  layout(): Omit<Layout, "reading"> {
    const cursors: Record<string, number> = {};
    for (const tab of this.open) cursors[tab.id] = tab.view.state.selection.main.head;
    return { tabs: this.open.map((t) => t.id), active: this.active, cursors };
  }

  /** Waits until everything typed in every tab has reached Rust. */
  async idle() {
    for (const tab of this.open) await tab.idle();
  }

  private show(tab: Tab | null) {
    const { notice, status } = this.lines;
    notice.textContent = tab?.notice ?? "";
    notice.hidden = !tab?.notice;
    const state = tab?.state;
    const problems = [state?.saveError, state?.textFileProblem, state?.recoveryProblem, state?.syncProblem]
      .filter((line): line is string => !!line);
    status.textContent = problems.join("\n");
    status.hidden = problems.length === 0;
    // A Style changed in the library: shown until the next edit records it.
    this.lines.style.textContent = state?.styleNotice ?? "";
    this.lines.style.hidden = !state?.styleNotice;
    this.showMoved(tab);
    this.events.notices(state?.notices ?? 0);
  }

  /** A banner for a tab whose Work went to the trash, or vanished, on another Device. */
  private showMoved(tab: Tab | null) {
    const el = this.lines.moved;
    el.replaceChildren();
    const kind = tab?.state?.moved?.kind;
    el.hidden = !tab || (kind !== "trashed" && kind !== "gone" && kind !== "diverged");
    if (!tab || el.hidden) return;
    const text = document.createElement("p");
    const button = (label: string, run: () => Promise<void>) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("click", () => run().catch((e) => this.events.error(String(e))));
      return b;
    };
    const id = tab.sync.id;
    if (kind === "trashed") {
      text.textContent = `${tab.name} was moved to the trash on another Device. Nothing is saved until you choose.`;
      el.append(text,
        button("Restore it", async () => {
          const restored = await backend.restore_open({ id });
          if (restored !== id) this.renamed(id, restored);
          tab.state = tab.state && { ...tab.state, moved: null };
          this.show(tab);
        }),
        button("Close (saved in the trash)", () => this.close(id)));
    } else {
      text.textContent = kind === "diverged"
        ? `${tab.name}'s History file was replaced by another copy of it that was edited separately. Mixing the two would break it, so nothing more is saved there. Keep what's here as a new Work.`
        : `${tab.name} is no longer in the Vault (deleted outside the app). Nothing is saved until you choose.`;
      el.append(text,
        button("Save as a new Work…", async () => {
          const name = await this.events.askName("What should the new Work be called?", `${tab.name} (saved)`);
          if (!name) return;
          const work = await backend.save_as_new({ id, name });
          await this.close(id, "discard");
          await this.add(work);
        }),
        button("Close without saving", () => this.close(id, "discard")));
    }
  }
}
