// The Comments tab: the Work comments, then the Work's Comments in text order, then the Detached
// ones, each with its Replies; adding a Comment or a Work comment; and replying, editing,
// resolving and deleting.
//
// It's drawn from the same answer from Rust as the editor's highlights, so the two always agree,
// and drawn again whenever the History changed. A form being filled in survives that.

import { colourOf } from "./reviewers";
import type { Reviewer } from "./bindings/Reviewer";
import type { CommentOp } from "./sync";
import type { CommentHighlight } from "./bindings/CommentHighlight";
import type { CommentReply } from "./bindings/CommentReply";
import { keyLabel } from "./keys";
import { SYMBOLS, symbolButton } from "./ui";

export type CommentsHooks = {
  /** The Work in front, if it's a Work. */
  work(): string | null;
  highlights(work: string): CommentHighlight[];
  /** The Comments shown on the Work's Inclusions (ADR 0015), by the Work they belong to. */
  includedMarks(work: string): IncludedHighlights[];
  /** `work` may be one that isn't open: a Comment shown on an Inclusion belongs to its own Work. */
  act(work: string, op: CommentOp): void;
  /** Adds a Comment on text selected in an Inclusion of `work`: kept in the Work it includes. */
  addIncluded(work: string, target: IncludedTarget, sender: string, body: string): Promise<void>;
  /** Selects part `part` of a Comment's text; returns how many parts there are. */
  show(work: string, comment: string, part: number): number;
  /** Opens one of the Work's Annotations (a Comment on it was clicked). */
  showAnnotation?(work: string, annotation: string): void;
  setPending(work: string, range: { from: number; to: number } | null): void;
  pendingRange(work: string): { from: number; to: number } | null;
  reviewers(): Promise<Reviewer[]>;
  /** How the Author is named in this Work (the Preamble's author name, or "Author"). */
  authorName(work: string): Promise<string>;
  /** Asks for a new Reviewer's name and adds them; null if cancelled. */
  newReviewer(): Promise<Reviewer | null>;
  showResolved(): boolean;
  /** The number of open Comments, for the tab's label. */
  counted(open: number): void;
  error(message: string): void;
};

/** An included Work's Comments shown on one of a Work's Inclusions. */
export type IncludedHighlights = { work: string; label: string; highlights: CommentHighlight[] };

/** Text selected in an Inclusion: its character, the selection in its text, what it includes (and its Work). */
export type IncludedTarget = { at: number; from: number; to: number; quote: string; label: string; work: string | null };

const AUTHOR = "author";
const NEW_REVIEWER = "new";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text) e.textContent = text;
  return e;
}

function button(label: string, run: () => void, title = ""): HTMLButtonElement {
  const b = el("button", "link", label);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    run();
  });
  return b;
}

function when(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function shorten(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The sender last picked on this Device. */
function lastSender(): string {
  try {
    return localStorage.getItem("comment-sender") ?? AUTHOR;
  } catch {
    return AUTHOR;
  }
}

function rememberSender(sender: string) {
  try {
    localStorage.setItem("comment-sender", sender);
  } catch {
    // not remembered, then: no harm done
  }
}

/**
 * The sections folded on this Device: "work" (Work comments), "text", "detached", and
 * "included:<Work>" for each included Work's.
 */
function foldedSections(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem("comments-folded") ?? "[]");
    return new Set(Array.isArray(saved) ? saved.filter((k): k is string => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

function rememberFolded(folded: Set<string>) {
  try {
    localStorage.setItem("comments-folded", JSON.stringify([...folded]));
  } catch {
    // not remembered, then: no harm done
  }
}

/** A form open in a card: its element stays across redraws, so nothing typed is lost. */
type OpenForm = { comment: string; element: HTMLElement };

export class CommentsPanel {
  private focused = new Set<string>();
  /** Which part of each split Comment "Show me" went to last. */
  private parts = new Map<string, number>();
  private form: OpenForm | null = null;
  /** The new Comment being written: its Work and its form. */
  private adding: { work: string; element: HTMLElement } | null = null;
  /** The sections whose cards are hidden (see `foldedSections`). */
  private folded = foldedSections();
  /** Is the Comments tab in view? While it isn't, the list isn't drawn, only counted. */
  private visible = true;
  /** Something changed while hidden: drawn when shown. */
  private stale = false;
  /** `focus` wants its card scrolled to, once the list is drawn. */
  private scrollToFocused = false;

  constructor(
    private readonly list: HTMLElement,
    private readonly newArea: HTMLElement,
    private readonly hooks: CommentsHooks,
  ) {}

  // ---- Senders ----

  /** A sender picker: the Author, the Reviewers not removed, and "New Reviewer…". */
  private async senderPicker(work: string, chosen: string): Promise<HTMLSelectElement> {
    const select = el("select", "comment-sender-picker");
    select.setAttribute("aria-label", "From");
    const fill = async (pick: string) => {
      const [reviewers, author] = await Promise.all([this.hooks.reviewers(), this.hooks.authorName(work)]);
      const options: HTMLOptionElement[] = [];
      const option = (value: string, text: string) => {
        const o = el("option", "", text);
        o.value = value;
        options.push(o);
      };
      option(AUTHOR, `${author} (you)`);
      for (const r of reviewers.filter((r) => !r.removed)) option(`reviewer/${r.id}`, r.role ? `${r.name} (${r.role})` : r.name);
      option(NEW_REVIEWER, "New Reviewer…");
      select.replaceChildren(...options);
      select.value = options.some((o) => o.value === pick && o.value !== NEW_REVIEWER) ? pick : AUTHOR;
    };
    await fill(chosen);
    let previous = select.value;
    select.addEventListener("change", () => {
      if (select.value !== NEW_REVIEWER) {
        previous = select.value;
        return;
      }
      void (async () => {
        const added = await this.hooks.newReviewer().catch((e) => {
          this.hooks.error(String(e));
          return null;
        });
        await fill(added ? `reviewer/${added.id}` : previous);
        previous = select.value;
      })();
    });
    return select;
  }

  /**
   * A small form: an optional sender picker, a text box, and Save / Cancel. Ctrl+Enter saves and
   * Escape cancels. `save` gets the text (and the sender, if there's a picker).
   */
  private textForm(options: {
    initial: string;
    placeholder: string;
    saveLabel: string;
    picker: HTMLSelectElement | null;
    save: (text: string, sender: string | null) => void;
    cancel: () => void;
  }): HTMLElement {
    const form = el("div", "comment-form");
    const box = el("textarea");
    box.rows = 3;
    box.value = options.initial;
    box.placeholder = options.placeholder;
    const save = () => {
      const text = box.value.trim();
      if (!text) {
        box.focus();
        return;
      }
      options.save(text, options.picker?.value ?? null);
    };
    box.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        save();
      } else if (e.key === "Escape") {
        e.preventDefault();
        options.cancel();
      }
    });
    const actions = el("div", "comment-form-actions");
    const saveButton = el("button", "", options.saveLabel);
    saveButton.type = "button";
    saveButton.addEventListener("click", save);
    const cancelButton = el("button", "", "Cancel");
    cancelButton.type = "button";
    cancelButton.addEventListener("click", () => options.cancel());
    actions.append(cancelButton, saveButton);
    if (options.picker) {
      const from = el("label", "comment-from", "From ");
      from.append(options.picker);
      form.append(from);
    }
    form.append(box, actions);
    form.addEventListener("click", (e) => e.stopPropagation());
    queueMicrotask(() => box.focus());
    return form;
  }

  // ---- Adding ----

  /** Starts a new Comment on `range` of the Work: outlined in the text until it's saved or cancelled. */
  async startAdding(work: string, range: { from: number; to: number }) {
    this.cancelAdding();
    this.hooks.setPending(work, range);
    const picker = await this.senderPicker(work, lastSender());
    const element = this.textForm({
      initial: "",
      placeholder: "Write the Comment…",
      saveLabel: "Save",
      picker,
      save: (body, sender) => {
        const at = this.hooks.pendingRange(work);
        if (!at) {
          this.hooks.error("The text this Comment was for has been deleted. Select some text and add it again.");
          return;
        }
        rememberSender(sender!);
        this.unfold("text");
        this.hooks.act(work, { op: "comment", from: at.from, to: at.to, sender: sender!, body });
        this.cancelAdding();
      },
      cancel: () => this.cancelAdding(),
    });
    const heading = el("p", "comment-new-heading", "New Comment on the outlined text");
    element.prepend(heading);
    this.adding = { work, element };
    this.newArea.replaceChildren(element);
    this.newArea.hidden = false;
  }

  /** Starts a new Work comment: on the Work as a whole, so no text is outlined. */
  async startAddingWork(work: string) {
    this.cancelAdding();
    const picker = await this.senderPicker(work, lastSender());
    const element = this.textForm({
      initial: "",
      placeholder: "Write the Comment…",
      saveLabel: "Save",
      picker,
      save: (body, sender) => {
        rememberSender(sender!);
        this.unfold("work");
        this.hooks.act(work, { op: "workComment", sender: sender!, body });
        this.cancelAdding();
      },
      cancel: () => this.cancelAdding(),
    });
    element.prepend(el("p", "comment-new-heading", "New Comment on the whole Work"));
    this.adding = { work, element };
    this.newArea.replaceChildren(element);
    this.newArea.hidden = false;
  }

  /** Starts a new Comment on one of the Work's Annotations as a whole (ADR 0020). */
  async startAddingAnnotation(work: string, annotation: string, quote: string) {
    this.cancelAdding();
    const picker = await this.senderPicker(work, lastSender());
    const element = this.textForm({
      initial: "",
      placeholder: "Write the Comment…",
      saveLabel: "Save",
      picker,
      save: (body, sender) => {
        rememberSender(sender!);
        this.unfold("annotations");
        this.hooks.act(work, { op: "annotationComment", annotation, quote, sender: sender!, body });
        this.cancelAdding();
      },
      cancel: () => this.cancelAdding(),
    });
    element.prepend(el("p", "comment-new-heading", `New Comment on the Annotation “${shorten(quote, 60)}”`));
    this.adding = { work, element };
    this.newArea.replaceChildren(element);
    this.newArea.hidden = false;
  }

  /**
   * Starts a new Comment on text selected in one of the Work's Inclusions. It's kept in the
   * Work the Inclusion shows (ADR 0015), so the form says which.
   */
  async startAddingIncluded(work: string, target: IncludedTarget) {
    this.cancelAdding();
    const picker = await this.senderPicker(work, lastSender());
    const element = this.textForm({
      initial: "",
      placeholder: "Write the Comment…",
      saveLabel: "Save",
      picker,
      save: (body, sender) => {
        rememberSender(sender!);
        if (target.work) this.unfold(`included:${target.work}`);
        this.cancelAdding();
        this.hooks.addIncluded(work, target, sender!, body).catch((e) => this.hooks.error(String(e)));
      },
      cancel: () => this.cancelAdding(),
    });
    const heading = el("p", "comment-new-heading", `New Comment on “${shorten(target.quote, 60)}”, kept in ${target.label.split(": ")[0]}`);
    element.prepend(heading);
    this.adding = { work, element };
    this.newArea.replaceChildren(element);
    this.newArea.hidden = false;
  }

  private cancelAdding() {
    if (!this.adding) return;
    this.hooks.setPending(this.adding.work, null);
    this.adding = null;
    this.newArea.replaceChildren();
    this.newArea.hidden = true;
  }

  // ---- Showing ----

  /** Highlighted text was clicked: these Comments are marked and scrolled to, their sections unfolded. */
  focus(ids: string[]) {
    this.focused = new Set(ids);
    const work = this.hooks.work();
    if (work) {
      if (this.hooks.highlights(work).some((m) => this.focused.has(m.id))) this.unfold("text");
      for (const group of this.hooks.includedMarks(work)) {
        if (group.highlights.some((m) => this.focused.has(m.id))) this.unfold(`included:${group.work}`);
      }
    }
    this.scrollToFocused = true;
    this.render();
  }

  /** The Comments tab came into view or went out of it. Shown, it catches up if it must. */
  setVisible(visible: boolean) {
    this.visible = visible;
    if (visible && this.stale) this.render();
  }

  // ---- Folding ----

  private unfold(key: string) {
    if (this.folded.delete(key)) rememberFolded(this.folded);
  }

  /**
   * A section's heading, which folds and unfolds it: its title, how many it holds, and (folded)
   * nothing below it. `rest` is what it shows when unfolded, note included.
   */
  private section(key: string, title: string, className: string, rest: HTMLElement[], count: number): HTMLElement[] {
    const folded = this.folded.has(key);
    const heading = el("h3", `comments-section-heading ${className}`);
    const toggle = el("button", "comments-section-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", String(!folded));
    toggle.title = folded ? "Show them" : "Hide them (on this Device)";
    toggle.append(el("span", "comments-section-title", title), el("span", "comments-section-count", String(count)));
    toggle.addEventListener("click", () => {
      if (this.folded.has(key)) this.folded.delete(key);
      else this.folded.add(key);
      rememberFolded(this.folded);
      this.render();
    });
    heading.append(toggle);
    return folded ? [heading] : [heading, ...rest];
  }

  /** Another Work is in front, or its Comments changed: draw the list again. */
  render() {
    const work = this.hooks.work();
    if (this.adding && this.adding.work !== work) this.cancelAdding();
    const highlights = work ? this.hooks.highlights(work) : [];
    const included = work ? this.hooks.includedMarks(work) : [];
    const everyHighlight = [...highlights, ...included.flatMap((g) => g.highlights)];
    if (this.form && !everyHighlight.some((m) => m.id === this.form!.comment)) this.form = null;
    this.hooks.counted(everyHighlight.filter((m) => !m.resolved).length);
    if (!this.visible) {
      this.stale = true;
      return;
    }
    this.stale = false;
    const shown =highlights.filter((m) => this.hooks.showResolved() || !m.resolved);
    const onWork = shown.filter((m) => m.onWork);
    const attached = shown.filter((m) => !m.onWork && m.ranges.length > 0);
    // On an Annotation as a whole: listed together, Detached while it's deleted.
    const onAnnotation = shown.filter((m) => m.onAnnotation && !m.annotationGone);
    const detached = shown.filter((m) => !m.onWork && m.ranges.length === 0 && !(m.onAnnotation && !m.annotationGone));
    const children: HTMLElement[] = [];
    // Comments on included text belong to the Work it comes from; acting on one acts there.
    const includedShown = included
      .map((g) => ({ ...g, highlights: g.highlights.filter((m) => this.hooks.showResolved() || !m.resolved) }))
      .filter((g) => g.highlights.length > 0);
    if (!work) {
      children.push(el("p", "muted", "Open a Work to see its Comments."));
    } else if (shown.length === 0 && includedShown.length === 0) {
      const resolved = highlights.length - shown.length;
      children.push(el("p", "muted", resolved > 0
        ? `No open Comments (${resolved} resolved).`
        : document.body.classList.contains("phone")
          ? "No Comments yet. Select some text, then tap Comment under it."
          : `No Comments yet. Select some text and right-click it${keyLabel("addComment") ? `, or press ${keyLabel("addComment")}` : ""}.`));
    }
    if (work) {
      // Each kind under a heading that folds it. Work comments first (Rust lists them oldest
      // first), like a cover note above the rest.
      if (onWork.length > 0) {
        children.push(...this.section("work", "On the whole Work", "comments-on-work-heading", onWork.map((m) => this.card(work, m)), onWork.length));
      }
      if (attached.length > 0) {
        children.push(...this.section("text", "On the text", "comments-on-text-heading", attached.map((m) => this.card(work, m)), attached.length));
      }
      if (onAnnotation.length > 0) {
        children.push(...this.section("annotations", "On Annotations", "comments-on-annotations-heading", onAnnotation.map((m) => this.card(work, m)), onAnnotation.length));
      }
      for (const group of includedShown) {
        children.push(...this.section(`included:${group.work}`, `In ${group.label}`, "comments-included-heading", [
          el("p", "muted comments-included-note", `Kept in ${group.work.split("/").pop()}, and shown there too.`),
          ...group.highlights.map((m) => this.card(group.work, m)),
        ], group.highlights.length));
      }
      if (detached.length > 0) {
        children.push(...this.section("detached", "Detached", "comments-detached-heading", [
          el("p", "muted comments-detached-note", "All of their text has been deleted. They're attached again if any of it comes back."),
          ...detached.map((m) => this.card(work, m)),
        ], detached.length));
      }
    }
    this.list.replaceChildren(...children);
    if (this.scrollToFocused) {
      this.scrollToFocused = false;
      this.list.querySelector(".comment-card.focused")?.scrollIntoView({ block: "nearest" });
    }
  }

  private card(work: string, highlight: CommentHighlight): HTMLElement {
    const card = el("article", "comment-card");
    card.dataset.id = highlight.id;
    card.classList.toggle("resolved", highlight.resolved);
    card.classList.toggle("focused", this.focused.has(highlight.id));
    card.style.setProperty("--sender", highlight.colour === "author" ? "var(--comment-author)" : highlight.colour === "unknown" ? "var(--comment-unknown)" : colourOf(highlight.colour));

    const header = el("header");
    header.append(el("strong", "comment-name", highlight.name), el("span", "comment-time", when(highlight.timeMs)));
    if (highlight.resolved) header.append(el("span", "comment-state", "Resolved"));
    card.append(header);
    // A Work comment has no text to quote.
    if (!highlight.onWork) card.append(el("blockquote", "comment-quote", shorten(highlight.quote, 120)));

    const editingThis = this.form?.comment === highlight.id && this.form.element.dataset.for === highlight.id;
    if (editingThis) card.append(this.form!.element);
    else card.append(el("div", "comment-body", highlight.body));
    if (highlight.otherBody !== null && !editingThis) card.append(this.conflict(work, highlight.id, highlight.body, highlight.otherBody));

    if (highlight.replies.length > 0) {
      const replies = el("div", "comment-replies");
      for (const reply of highlight.replies) replies.append(this.reply(work, highlight.id, reply));
      card.append(replies);
    }

    const actions = el("div", "comment-actions");
    // Resolve is a switch: lit while resolved, and pressed again it reopens the Comment.
    const resolve = symbolButton(highlight.resolved ? "Reopen" : "Resolve", SYMBOLS.resolve,
      () => this.hooks.act(work, { op: "resolve", id: highlight.id, resolved: !highlight.resolved }),
      highlight.resolved ? "Resolved: reopen it" : "Resolve");
    resolve.setAttribute("aria-pressed", String(highlight.resolved));
    actions.append(
      symbolButton("Reply", SYMBOLS.reply, () => void this.openReply(work, highlight.id)),
      resolve,
      symbolButton("Edit", SYMBOLS.edit, () => void this.openEdit(work, highlight.id, highlight.id, highlight.body, highlight.sender)),
      symbolButton("Delete", SYMBOLS.delete, () => this.hooks.act(work, { op: "deleteComment", id: highlight.id }), "Delete it and its Replies (the History keeps it, so it can be restored)"),
    );
    if (highlight.ranges.length > 1) {
      actions.append(symbolButton(`Show me (${highlight.ranges.length} places)`, SYMBOLS.goTo, () => {
        const part = (this.parts.get(highlight.id) ?? -1) + 1;
        this.parts.set(highlight.id, part);
        this.hooks.show(work, highlight.id, part);
      }, `Show me: its text was split by a Move into ${highlight.ranges.length} places, each click the next`, highlight.ranges.length));
    }
    card.append(actions);
    // A Reply being written goes at the bottom of its Comment.
    if (this.form?.comment === highlight.id && this.form.element.dataset.for === `reply:${highlight.id}`) card.append(this.form.element);
    // A reply being edited sits in place of the reply (see `reply`).

    // Clicking the card selects its text (the first place, if it's in several). Not its buttons
    // or forms: on the phone, showing the text leaves the Comments screen.
    card.addEventListener("click", (e) => {
      if ((e.target as Element).closest("button, input, textarea, select, a, form")) return;
      if (highlight.ranges.length > 0) this.hooks.show(work, highlight.id, 0);
      else if (highlight.onAnnotation && !highlight.annotationGone) this.hooks.showAnnotation?.(work, highlight.onAnnotation);
    });
    return card;
  }

  private reply(work: string, comment: string, reply: CommentReply): HTMLElement {
    const row = el("div", "comment-reply");
    row.style.setProperty("--sender", reply.colour === "author" ? "var(--comment-author)" : reply.colour === "unknown" ? "var(--comment-unknown)" : colourOf(reply.colour));
    const header = el("header");
    header.append(el("strong", "comment-name", reply.name), el("span", "comment-time", when(reply.timeMs)));
    row.append(header);
    if (this.form?.comment === comment && this.form.element.dataset.for === reply.id) {
      row.append(this.form.element);
      return row;
    }
    row.append(el("div", "comment-body", reply.body));
    if (reply.otherBody !== null) row.append(this.conflict(work, reply.id, reply.body, reply.otherBody));
    const actions = el("div", "comment-actions");
    actions.append(
      symbolButton("Edit", SYMBOLS.edit, () => void this.openEdit(work, comment, reply.id, reply.body, reply.sender), "Edit this Reply"),
      symbolButton("Delete", SYMBOLS.delete, () => this.hooks.act(work, { op: "deleteComment", id: reply.id }), "Delete this Reply (the History keeps it)"),
    );
    row.append(actions);
    return row;
  }

  /** Two Devices edited the text without seeing each other's edit: this one won; the other can be used instead. */
  private conflict(work: string, id: string, body: string, other: string): HTMLElement {
    const box = el("div", "comment-conflict");
    box.append(el("p", "", "This was changed on two Devices at the same time, and the text above won. The other version:"));
    box.append(el("div", "comment-body", other));
    const actions = el("div", "comment-actions");
    actions.append(
      button("Use the other one", () => this.hooks.act(work, { op: "editComment", id, body: other })),
      button("Keep this one", () => this.hooks.act(work, { op: "editComment", id, body })),
    );
    box.append(actions);
    box.addEventListener("click", (e) => e.stopPropagation());
    return box;
  }

  private closeForm() {
    this.form = null;
    this.render();
  }

  private async openReply(work: string, comment: string) {
    const picker = await this.senderPicker(work, lastSender());
    const element = this.textForm({
      initial: "",
      placeholder: "Reply…",
      saveLabel: "Reply",
      picker,
      save: (body, sender) => {
        rememberSender(sender!);
        this.hooks.act(work, { op: "reply", comment, sender: sender!, body });
        this.closeForm();
      },
      cancel: () => this.closeForm(),
    });
    element.dataset.for = `reply:${comment}`;
    this.form = { comment, element };
    this.render();
  }

  /** Edits a Comment's or Reply's text, and who sent it. */
  private async openEdit(work: string, comment: string, id: string, body: string, sender: string) {
    const picker = await this.senderPicker(work, sender);
    const element = this.textForm({
      initial: body,
      placeholder: "",
      saveLabel: "Save",
      picker,
      save: (text, chosen) => {
        if (text !== body) this.hooks.act(work, { op: "editComment", id, body: text });
        if (chosen && chosen !== sender) this.hooks.act(work, { op: "setCommentSender", id, sender: chosen });
        this.closeForm();
      },
      cancel: () => this.closeForm(),
    });
    element.dataset.for = id;
    this.form = { comment, element };
    this.render();
  }
}
