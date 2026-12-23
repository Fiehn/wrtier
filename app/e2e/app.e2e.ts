// The WebKit tests: what can differ between web engines, in the real interface with the Rust
// side replaced by the in-memory backend (src/backend/memory.ts), its Vault seeded with
// e2e/world.ts (one Work, "Rain", open at the start). See playwright.config.ts.

import { test as base, expect, type Locator, type Page } from "@playwright/test";
import { onBackend, seed } from "./backend";
import { world } from "./world";
import type { WorkState } from "../src/bindings/WorkState";

/** An op the editor sent, any of its fields looked at. */
type SentOp = { op: string; from?: number; to?: number; at?: number; text?: string; body?: string; [field: string]: unknown };

/**
 * `page`: the in-memory Vault seeded with the world (a test seeds more before going to "/"), and
 * the test fails on any error in the page, or on any command the in-memory backend has no
 * handler for. `app`: that page loaded, with Rain open.
 */
const test = base.extend<{ app: Page }>({
  page: async ({ page }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await seed(page, world);
    await use(page);
      expect(await onBackend(page, (b) => b.unimplemented), "commands the in-memory backend has no handler for").toEqual([]);
  },
  app: async ({ page }, use) => {
    await page.goto("/");
    await expect(line(page, "She walked home.")).toBeVisible();
    await use(page);
  },
});

const line = (page: Page, text: string): Locator => page.locator(".cm-line", { hasText: text }).first();
const ops = (page: Page): Promise<SentOp[]> => onBackend(page, (b) => b.calls("edit").flatMap((call) => call.ops as SentOp[]));
const textOf = (page: Page): Promise<string> => onBackend(page, (b) => b.vault.texts.Rain);

/** Puts the cursor at the end of a line. */
async function endOf(page: Page, text: string) {
  await line(page, text).click();
  await page.keyboard.press("End");
}

/** Picks `label` in the tab row's ⌄ menu: what can be done with the tab in front. */
async function fromTabMenu(page: Page, label: string) {
  await page.locator("#tab-menu").click();
  await page.locator("#menu button", { hasText: label }).click();
}

/** Selects a whole line's text. */
async function selectLine(page: Page, text: string) {
  await line(page, text).click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
}

test("typing reaches Rust as typed", async ({ app }) => {
  await endOf(app, "The end.");
  await app.keyboard.type(" Really, the end.");
  await expect(line(app, "The end. Really, the end.")).toBeVisible();
  await expect.poll(() => textOf(app)).toContain("The end. Really, the end.\n");
  expect((await ops(app)).some((op) => op.op === "type")).toBe(true);
});

test("the Formatted view hides markup, and shows it while the cursor is inside", async ({ app }) => {
  await endOf(app, "Morning came slowly.");
  await app.keyboard.type(" It was _quiet_ there.");
  // The cursor is past the emphasis, so its marks are hidden already.
  const morning = line(app, "Morning came slowly.");
  await expect(morning).toHaveText("Morning came slowly. It was quiet there.");
  await expect(morning.locator(".cm-tp-emph")).toHaveText("quiet");
  await morning.locator(".cm-tp-emph").click(); // the cursor inside "quiet"
  await expect(morning).toHaveText("Morning came slowly. It was _quiet_ there.");
  await line(app, "She walked home.").click();
  await expect(morning).toHaveText("Morning came slowly. It was quiet there.");
  await expect.poll(() => textOf(app)).toContain("Morning came slowly. It was _quiet_ there.");
});

test("Ctrl+F finds in the whole Work, past the lines drawn, and Replace all is one op", async ({ page }) => {
  // Far more text than the editor draws at once, with the rain at the very end.
  await seed(page, (vault) => {
    vault.texts.Rain += "Filler line.\n\n".repeat(400) + "The *rain* had stopped at last.\n";
  });
  await page.goto("/");
  await expect(line(page, "She walked home.")).toBeVisible();
  await line(page, "She walked home.").click();
  await page.keyboard.press("Control+f");
  const bar = page.locator("#find-bar");
  await expect(bar).toBeVisible();
  await expect(page.locator("#find-input")).toBeFocused();
  // As it reads: the stars around "rain" are hidden, so "rain had" finds it.
  await page.keyboard.type("rain had");
  await expect(page.locator("#find-count")).toHaveText("2 of 2"); // the first after the cursor is the far one
  await expect(line(page, "had stopped at last.").locator(".cm-find-current")).toBeVisible();
  await page.keyboard.press("Control+h");
  await expect(page.locator("#replace-input")).toBeFocused();
  await page.keyboard.type("snow has");
  await page.locator("#replace-all").click();
  await expect(page.locator("#find-note")).toHaveText("Replaced 2.");
  await expect.poll(() => onBackend(page, (b) => b.vault.texts.Rain)).toContain("The *snow* has stopped at last.");
  expect((await ops(page)).filter((op) => op.op === "replace")).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(bar).toBeHidden();
});

test("the Raw view shows every mark, coloured by Typst", async ({ app }) => {
  await endOf(app, "She walked home.");
  await app.keyboard.press("Control+e");
  await expect(app.locator(".cm-line .typ-heading", { hasText: "= Two" })).toBeVisible();
  await app.keyboard.press("Control+e"); // back to the Formatted view: no colouring there
  await expect(app.locator(".typ-heading")).toHaveCount(0);
});

test("dragging a selection is a Move", async ({ app }) => {
  await selectLine(app, "She walked home.");
  const from = await line(app, "She walked home.").boundingBox();
  const to = await line(app, "The end.").boundingBox();
  await app.mouse.move(from!.x + 20, from!.y + from!.height / 2);
  await app.mouse.down();
  await app.mouse.move(to!.x + 5, to!.y + to!.height / 2, { steps: 10 });
  await app.mouse.move(to!.x + 3, to!.y + to!.height / 2, { steps: 2 });
  await app.mouse.up();
  await expect.poll(async () => (await ops(app)).find((op) => op.op === "move")).toBeTruthy();
  const move = (await ops(app)).find((op) => op.op === "move")!;
  const before = "= One\n\nThe rain had stopped. The street was wet.\n\n";
  expect([move.from, move.to]).toEqual([before.length, before.length + "She walked home.".length]);
  expect((await ops(app)).some((op) => op.op === "type" || op.op === "paste"), "never typed or pasted").toBe(false);
  await expect.poll(() => textOf(app)).toContain("She walked home.The end.");
});

test("dragging a Chapter in the Chapter list moves it", async ({ app }) => {
  const chapters = app.locator("#chapters-list li[draggable=true]");
  await expect(chapters).toHaveCount(3);
  await chapters.filter({ hasText: "Three" }).dragTo(chapters.filter({ hasText: "One" }));
  await expect.poll(() => textOf(app)).toMatch(/^= Three\n/);
  const sent = await ops(app);
  expect(sent.some((op) => op.op === "move")).toBe(true);
  expect(sent.some((op) => op.op === "type" || op.op === "paste" || op.op === "delete"), "only Moves").toBe(false);
  await expect(chapters.first()).toContainText("Three");
});

test("right-click on a selection adds a Comment", async ({ app }) => {
  await selectLine(app, "Morning came slowly.");
  await line(app, "Morning came slowly.").click({ button: "right", position: { x: 30, y: 8 } });
  await app.getByRole("menuitem", { name: /Add Comment/ }).click();
  const box = app.locator("#comments-new textarea");
  await expect(box).toBeVisible();
  await box.fill("Too slow?");
  await app.locator("#comments-new").getByRole("button", { name: "Save" }).click();
  await expect.poll(async () => (await ops(app)).find((op) => op.op === "comment")).toBeTruthy();
  const comment = (await ops(app)).find((op) => op.op === "comment")!;
  const start = (await textOf(app)).indexOf("Morning came slowly.");
  expect([comment.from, comment.to, comment.body]).toEqual([start, start + "Morning came slowly.".length, "Too slow?"]);
  await expect(app.locator(".cm-comment", { hasText: "Morning came slowly." })).toBeVisible();
});

test("the Comments tab, while hidden, draws nothing as the Work is typed in, and catches up once when shown", async ({ app }) => {
  await selectLine(app, "Morning came slowly.");
  await line(app, "Morning came slowly.").click({ button: "right", position: { x: 30, y: 8 } });
  await app.getByRole("menuitem", { name: /Add Comment/ }).click();
  await app.locator("#comments-new textarea").fill("Too slow?");
  await app.locator("#comments-new").getByRole("button", { name: "Save" }).click();
  await expect(app.locator(".comment-card")).toHaveCount(1);
  // The Pages in front: the Comments tab is hidden. Each time its list is drawn, it's counted.
  await app.locator("#panel-tab-pages").click();
  await app.evaluate(() => {
    const w = window as unknown as { draws: number };
    w.draws = 0;
    new MutationObserver(() => w.draws++).observe(document.getElementById("comments-list")!, { childList: true });
  });
  const draws = () => app.evaluate(() => (window as unknown as { draws: number }).draws);
  const edits = () => onBackend(app, (b) => b.calls("edit").length);
  const before = await edits();
  await endOf(app, "Morning came slowly.");
  await app.keyboard.type(" At last.");
  await expect.poll(edits).toBeGreaterThan(before);
  await app.waitForTimeout(1000); // past the highlights that come back with each burst
  expect(await draws()).toBe(0);
  // Shown: drawn once, still with its Comment.
  await app.locator("#panel-tab-comments").click();
  await expect(app.locator(".comment-card")).toHaveCount(1);
  await app.waitForTimeout(500);
  expect(await draws()).toBe(1);
});

test("the Comments panel adds a Work comment, listed first with no quote", async ({ app }) => {
  // One on the text first, so the Work comment has something to come before.
  await selectLine(app, "Morning came slowly.");
  await line(app, "Morning came slowly.").click({ button: "right", position: { x: 30, y: 8 } });
  await app.getByRole("menuitem", { name: /Add Comment/ }).click();
  await app.locator("#comments-new textarea").fill("Too slow?");
  await app.locator("#comments-new").getByRole("button", { name: "Save" }).click();
  await expect(app.locator(".comment-card")).toHaveCount(1);

  await app.getByRole("button", { name: "Comment on this Work" }).click();
  await expect(app.locator("#comments-new")).toContainText("New Comment on the whole Work");
  await expect(app.locator(".cm-comment-pending")).toHaveCount(0);
  await app.locator("#comments-new textarea").fill("The ending drags.");
  await app.locator("#comments-new").getByRole("button", { name: "Save" }).click();

  await expect.poll(async () => (await ops(app)).find((op) => op.op === "workComment")).toBeTruthy();
  const sent = (await ops(app)).find((op) => op.op === "workComment")!;
  expect([sent.sender, sent.body]).toEqual(["author", "The ending drags."]);
  await expect(app.locator("#comments-new")).toBeHidden();
  await expect(app.locator("#comments-list .comments-section-title")).toHaveText(["On the whole Work", "On the text"]);
  const cards = app.locator(".comment-card");
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toContainText("The ending drags.");
  await expect(cards.first().locator(".comment-quote")).toHaveCount(0);
  await expect(cards.nth(1).locator(".comment-quote")).toHaveText("Morning came slowly.");

  // Each kind folds under its heading, remembered on this Device.
  const onWork = app.locator(".comments-on-work-heading button");
  await onWork.click();
  await expect(onWork).toHaveAttribute("aria-expanded", "false");
  await expect(onWork).toContainText("1");
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText("Too slow?");
  expect(await app.evaluate(() => localStorage.getItem("comments-folded"))).toBe(JSON.stringify(["work"]));
  await app.locator(".comments-on-text-heading button").click();
  await expect(cards).toHaveCount(0);
  await expect(app.locator("#comments-list .comments-section-title")).toHaveText(["On the whole Work", "On the text"]);
  await onWork.click();
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText("The ending drags.");

  // Clicking a highlight unfolds the text's Comments to show it.
  await app.locator(".cm-comment", { hasText: "Morning came slowly." }).click();
  await expect(cards).toHaveCount(2);
  await expect(app.locator(".comment-card.focused")).toContainText("Too slow?");
  await app.locator(".comments-on-work-heading button").click();
  await app.screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/work-comment.png` : undefined });
});

test("the sidebar and the right panel hide and show", async ({ app }) => {
  const sidebar = app.locator("#sidebar");
  const panel = app.locator("#side-panel");
  await expect(sidebar).toBeVisible();
  await app.keyboard.press("Control+\\");
  await expect(sidebar).toBeHidden();
  await app.keyboard.press("Control+\\");
  await expect(sidebar).toBeVisible();

  const panelShown = await panel.isVisible();
  await app.keyboard.press("Control+Shift+P");
  await expect(panel).toBeVisible({ visible: !panelShown });
  await app.keyboard.press("Control+Shift+P");
  await expect(panel).toBeVisible({ visible: panelShown });
});

test("the panels are resized by dragging their edges, and the widths are remembered", async ({ app }) => {
  const sidebar = app.locator("#sidebar");
  const panel = app.locator("#side-panel");
  const sidebarEdge = app.locator("#sidebar-resizer");
  const panelEdge = app.locator("#panel-resizer");
  const width = (l: Locator) => l.evaluate((e) => Math.round(e.getBoundingClientRect().width));
  /** Drags a handle sideways by `by` pixels, in a few steps as a hand would. */
  async function drag(handle: Locator, ...steps: number[]) {
    const box = (await handle.boundingBox())!;
    let x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await app.mouse.move(x, y);
    await app.mouse.down();
    for (const by of steps) await app.mouse.move((x += by), y, { steps: 3 });
    await app.mouse.up();
  }
  if (!(await panel.isVisible())) await app.keyboard.press("Control+Shift+P");
  await expect(panel).toBeVisible();

  // Today's widths, at first.
  expect(await width(sidebar)).toBe(280);
  expect(await width(panel)).toBe(538); // 42% of 1280

  await drag(panelEdge, -40); // the Side panel's edge is on its left
  expect(await width(panel)).toBe(578);
  // As wide as it can go: the editor keeps 400px.
  await drag(panelEdge, -400);
  expect(await width(panel)).toBe(1280 - 280 - 400);
  await panelEdge.dblclick();
  expect(await width(panel)).toBe(538);

  // A wider Vault browser: the Side panel gives way so the editor keeps its 400px.
  await drag(sidebarEdge, 100);
  expect(await width(sidebar)).toBe(380);
  expect(await width(panel)).toBe(1280 - 380 - 400);

  // Dragged all the way: hidden, and dragging back out before letting go brings it back.
  await drag(sidebarEdge, -300, 150);
  await expect(sidebar).toBeVisible();
  expect(await width(sidebar)).toBe(230);
  // Hidden by dragging, it comes back at the width it had before that drag.
  await drag(sidebarEdge, -200);
  await expect(sidebar).toBeHidden();
  await expect(sidebarEdge).toBeHidden();
  await app.keyboard.press("Control+\\");
  await expect(sidebar).toBeVisible();
  expect(await width(sidebar)).toBe(230);

  // The keyboard: arrows move the edge, Enter goes back to the default.
  await panelEdge.focus();
  await app.keyboard.press("ArrowLeft");
  expect(await width(panel)).toBe(538 + 16);
  await app.keyboard.press("Shift+ArrowRight");
  expect(await width(panel)).toBe(538 + 16 - 64);
  await app.keyboard.press("Home");
  expect(await width(panel)).toBe(290); // its narrowest: room for its tab row
  await app.keyboard.press("Enter");
  expect(await width(panel)).toBe(538);
  await drag(panelEdge, -40);

  // A narrower window shows them narrower (the Side panel first) without forgetting.
  await app.setViewportSize({ width: 900, height: 800 });
  expect(await width(panel)).toBe(290);
  expect(await width(sidebar)).toBe(900 - 400 - 290);
  await app.setViewportSize({ width: 1280, height: 800 });
  expect(await width(sidebar)).toBe(230);
  expect(await width(panel)).toBe(578);

  // Remembered on this Device.
  await app.reload();
  await expect(line(app, "She walked home.")).toBeVisible();
  expect(await width(sidebar)).toBe(230);
  expect(await width(panel)).toBe(578);
});

test("the Page preview zooms by its menu, its keys and Ctrl + wheel, keeping the spot in view", async ({ app }) => {
  const panel = app.locator("#side-panel");
  const list = app.locator("#preview-pages");
  const zoom = app.locator("#preview-zoom");
  const first = list.locator(".page").first();
  const width = (l: Locator) => l.evaluate((e) => Math.round(e.getBoundingClientRect().width));
  /** The page in the middle of the view. */
  const middlePage = () =>
    list.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return (hit?.closest(".page") as HTMLElement | null)?.dataset.page ?? null;
    });

  // Eight A5 pages (420 × 595 points).
  if (await panel.isVisible()) await app.keyboard.press("Control+Shift+P");
  await onBackend(app, (b) => {
    b.vault.pages = Array.from({ length: 8 }, () => ({ width: 420, height: 595 }));
  });
  await app.keyboard.press("Control+Shift+P");
  await app.locator("#panel-tab-pages").click();
  await expect(list.locator(".page img")).not.toHaveCount(0);

  // Fit width at first: as wide as the column.
  await expect(zoom).toHaveValue("width");
  const column = await list.evaluate((el) => el.clientWidth - 32);
  expect(await width(first)).toBe(column);

  // 100% is the real size: 420pt is 560 CSS pixels, wider than the panel, so it scrolls sideways.
  await zoom.selectOption("1");
  expect(await width(first)).toBe(560);
  expect(await list.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

  // Fit page: a whole page in view.
  await zoom.selectOption("page");
  const room = await list.evaluate((el) => el.clientHeight - 8 - 14);
  expect(await first.evaluate((e) => Math.round(e.getBoundingClientRect().height))).toBe(room);

  // The keys, while the pages have the focus; the spot in the middle stays there.
  await zoom.selectOption("1");
  await list.evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  const middle = await middlePage();
  expect(middle).not.toBeNull();
  await list.focus();
  await app.keyboard.press("Control+=");
  await expect(zoom).toHaveValue("1.25");
  expect(await width(first)).toBe(700);
  expect(await middlePage()).toBe(middle);
  await app.keyboard.press("Control+-");
  await app.keyboard.press("Control+-");
  await expect(zoom).toHaveValue("0.75");
  expect(await middlePage()).toBe(middle);
  await app.screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/zoom.png` : undefined });
  await app.keyboard.press("Control+0");
  await expect(zoom).toHaveValue("width");

  // Ctrl + wheel over the pages: about 10% a notch, and the menu shows where it landed.
  await zoom.selectOption("1");
  await first.hover();
  await app.keyboard.down("Control");
  await app.mouse.wheel(0, -100);
  await app.keyboard.up("Control");
  await expect.poll(() => width(first)).toBeGreaterThan(560);
  const landed = Number(await zoom.inputValue());
  expect(landed).toBeGreaterThan(1);
  expect(landed).toBeLessThanOrEqual(1.25);

  // In the editor, the keys do nothing to the pages.
  await line(app, "She walked home.").click();
  const before = await width(first);
  await app.keyboard.press("Control+=");
  expect(await width(first)).toBe(before);

  // Remembered on this Device.
  await app.reload();
  await expect(line(app, "She walked home.")).toBeVisible();
  await expect(zoom).toHaveValue(String(landed));
});

test("coming back to a Work's tab shows Typesetting until its pages have compiled again", async ({ page }) => {
  await seed(page, (vault) => {
    vault.layout = { tabs: ["Rain", "Zampanò"], active: "Rain", cursors: {}, reading: null };
    vault.pages = Array.from({ length: 3 }, () => ({ width: 420, height: 595 }));
    vault.milestones.Rain = [{ id: "00000001:90", name: "Sent", timeMs: 0 }];
  });
  await page.goto("/");
  await expect(line(page, "She walked home.")).toBeVisible();
  await page.getByRole("button", { name: "Show the panel" }).click();
  await page.locator("#panel-tab-pages").click();
  const list = page.locator("#preview-pages");
  const version = page.locator("#preview-version");
  const tab = (name: string) => page.locator("#tabbar .tab", { hasText: name });
  const gate = (release: boolean) => page.evaluate((release) => {
    const w = window as unknown as { releaseCompile?: () => void };
    if (release) {
      w.releaseCompile?.();
      w.releaseCompile = undefined;
    }
    return typeof w.releaseCompile === "function";
  }, release);

  // Both Works compile for now; the preview is on Rain.
  await expect(list.locator(".page")).toHaveCount(3);
  await expect(list.locator(".page img")).not.toHaveCount(0);
  // Another Work in front, then Rain again. Its compile is held until the test lets it return.
  await tab("Zampanò").locator(".tab-name").click();
  await expect(list.locator(".page")).toHaveCount(3);
  await onBackend(page, (b) => {
    b.handle("compile_preview", async (_args, vault) => {
      await new Promise<void>((resolve) => {
        (window as unknown as { releaseCompile?: () => void }).releaseCompile = resolve;
      });
      return { pages: vault.pages, stale: false, errors: [], warnings: [], deviceFonts: [], ms: 1 };
    });
  });
  await tab("Rain").locator(".tab-name").click();
  await expect(list).toHaveAttribute("data-empty", "typesetting");
  await expect(list.locator(".page")).toHaveCount(0);
  expect(await list.evaluate((el) => getComputedStyle(el, "::before").content)).toContain("Typesetting");
  // The compile is in flight when it has reached the backend; the state holds until it returns.
  await expect.poll(() => gate(false)).toBe(true);
  await expect(list).toHaveAttribute("data-empty", "typesetting");
  await gate(true);
  await expect(list).toHaveAttribute("data-empty", "");
  await expect(list.locator(".page")).toHaveCount(3);
  await expect(list.locator(".page img")).not.toHaveCount(0);

  // From the Work as it was at a Milestone back to Now: the same state while the pages compile.
  await expect(version).toBeVisible();
  await version.selectOption("00000001:90");
  await expect(list).toHaveAttribute("data-empty", "typesetting");
  await expect(list.locator(".page")).toHaveCount(0);
  await expect.poll(() => gate(false)).toBe(true);
  await gate(true);
  await expect(list).toHaveAttribute("data-empty", "");
  await expect(list.locator(".page")).toHaveCount(3);
  await version.selectOption({ index: 0 });
  await expect(list).toHaveAttribute("data-empty", "typesetting");
  await expect(list.locator(".page")).toHaveCount(0);
  await expect.poll(() => gate(false)).toBe(true);
  await gate(true);
  await expect(list).toHaveAttribute("data-empty", "");
  await expect(list.locator(".page")).toHaveCount(3);
  await expect(list.locator(".page img")).not.toHaveCount(0);
});

test("the Page preview frees pictures of pages far from the view and draws them again on the way back", async ({ page }) => {
  const total = 60;
  await seed(page, (vault) => {
    vault.pages = Array.from({ length: 60 }, () => ({ width: 420, height: 595 }));
  });
  await page.goto("/");
  await expect(line(page, "She walked home.")).toBeVisible();
  await page.getByRole("button", { name: "Show the panel" }).click();
  await page.locator("#panel-tab-pages").click();
  const list = page.locator("#preview-pages");
  await expect(list.locator(".page")).toHaveCount(total);
  const first = list.locator(".page").first();
  await expect(first.locator("img")).toHaveCount(1);
  const layout = () => list.evaluate((el) => {
    const page = el.querySelector<HTMLElement>(".page")!;
    return { scrollHeight: el.scrollHeight, width: page.offsetWidth, height: page.offsetHeight };
  });
  const before = await layout();
  const firstSrc = await first.locator("img").getAttribute("src");

  // Scroll through every page, a screen at a time, letting each be drawn as it comes near.
  const step = await list.evaluate((el) => Math.max(1, Math.floor(el.clientHeight * 0.75)));
  for (let top = 0; top < before.scrollHeight; top += step) {
    await list.evaluate((el, top) => { el.scrollTop = top; }, top);
    await page.waitForTimeout(40);
  }
  await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect.poll(() => onBackend(page, (b) => new Set(b.calls("preview_page").map((c) => c.page)).size), { timeout: 15000 }).toBe(total);
  await expect(list.locator('.page[data-page="59"] img')).toHaveCount(1);
  const count = () => list.evaluate((el) => {
    const pages = Array.from(el.querySelectorAll<HTMLElement>(".page"));
    const hasPicture = (page: HTMLElement) => {
      const img = page.querySelector("img");
      return !!img && (img.getAttribute("src") ?? "") !== "";
    };
    const top = el.scrollTop;
    const bottom = top + el.clientHeight;
    const margin = el.clientHeight * 3;
    let far = 0;
    for (const page of pages) {
      if (!hasPicture(page)) continue;
      const pageTop = page.offsetTop;
      const pageBottom = pageTop + page.offsetHeight;
      if (pageBottom < top - margin || pageTop > bottom + margin) far++;
    }
    return { kept: pages.filter(hasPicture).length, far };
  });
  const after = await count();
  console.log(`PICTURES: ${after.kept} of ${total} kept; ${after.far} are more than three screens away`);
  expect(after.far, `${after.far} of ${after.kept} kept pictures are more than three screens away (${after.kept} of ${total} kept)`).toBe(0);
  expect(after.kept).toBeGreaterThan(0);
  await expect(first.locator("img")).toHaveCount(0);

  // Scrolling back draws the first page again, without changing the layout or the scroll position.
  await list.evaluate((el) => { el.scrollTop = 0; });
  await expect(first.locator("img")).toHaveCount(1);
  await expect(first.locator("img")).toHaveAttribute("src", /^blob:/);
  expect(await first.locator("img").getAttribute("src")).not.toBe(firstSrc);
  expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
  expect(await layout()).toEqual(before);
});

test("a far page the cursor jumps to is drawn, and clicking it leads back to the text", async ({ page }) => {
  await seed(page, (vault) => {
    vault.pages = Array.from({ length: 60 }, () => ({ width: 420, height: 595 }));
  });
  await page.goto("/");
  await expect(line(page, "She walked home.")).toBeVisible();
  await page.getByRole("button", { name: "Show the panel" }).click();
  await page.locator("#panel-tab-pages").click();
  const list = page.locator("#preview-pages");
  await expect(list.locator(".page")).toHaveCount(60);
  await expect(list.locator(".page").first().locator("img")).toHaveCount(1);
  await onBackend(page, (b) => {
    b.handle("preview_locate", () => ({ page: 40, x: 80, y: 100 }));
    b.handle("preview_jump", () => ({ kind: "text", at: 7, included: null }));
  });
  // The cursor moves: the preview scrolls to the far page it is on and draws it.
  await line(page, "The end.").click();
  const far = list.locator('.page[data-page="40"]');
  await expect(far.locator("img")).toHaveCount(1);
  await expect.poll(() => far.evaluate((el) => {
    const view = el.parentElement!;
    const a = el.getBoundingClientRect(), b = view.getBoundingClientRect();
    return a.top < b.bottom && a.bottom > b.top;
  })).toBe(true);
  await far.click({ position: { x: 30, y: 30 } });
  await expect.poll(() => onBackend(page, (b) => b.calls("preview_jump").length)).toBe(1);
  expect(await onBackend(page, (b) => b.calls("preview_jump")[0])).toMatchObject({ id: "Rain", page: 40 });
  await expect.poll(() => page.evaluate(() => {
    const node = window.getSelection()?.anchorNode;
    const el = node instanceof Element ? node : node?.parentElement;
    return el?.closest(".cm-line")?.textContent ?? "";
  })).toBe("The rain had stopped. The street was wet.");
});

test("Find in Vault finds in every Work, opens matches in a passing tab, and keeps up", async ({ page }) => {
  await seed(page, (vault) => {
    vault.texts["Zampanò"] += "\n= Ending\n\nA *lighthouse* -- far off.\n";
    vault.texts.Salt = "= Shore\n\nThe lighthouse stood alone.\n";
  });
  await page.goto("/");
  await expect(line(page, "She walked home.")).toBeVisible();

  const panel = page.locator("#vault-find");
  const input = page.locator("#vault-find-input");
  const summary = page.locator("#vault-find-summary");
  const group = (name: string) => page.locator(".vf-work", { has: page.locator(".vf-work-name", { hasText: name }) });
  const tab = (name: string) => page.locator(".tab", { has: page.locator(".tab-name", { hasText: name }) });

  // Ctrl+Shift+F: in place of the Works list, the cursor in the field.
  await page.keyboard.press("Control+Shift+F");
  await expect(panel).toBeVisible();
  await expect(page.locator("#works")).toBeHidden();
  await expect(input).toBeFocused();

  // As it reads: markup hidden, -- a dash; each match under its Chapter. Rain (open) has none.
  await input.fill("lighthouse");
  await expect(summary).toHaveText("2 matches in 2 Works");
  await expect(group("Zampanò").locator(".vf-chapter")).toHaveText("Ending");
  await expect(group("Zampanò").locator(".vf-match")).toHaveText("A lighthouse – far off.");
  await expect(group("Salt").locator(".vf-match mark")).toHaveText("lighthouse");
  await expect(group("Rain")).toHaveCount(0);

  // A match opens its Work in a passing tab; the next Work found takes its place.
  await group("Zampanò").locator(".vf-match").click();
  await expect(tab("Zampanò")).toHaveClass(/passing/);
  await expect(tab("Zampanò")).toHaveClass(/active/);
  await expect(page.locator(".cm-line", { hasText: "far off" }).first()).toBeVisible();
  await group("Salt").locator(".vf-match").click();
  await expect(tab("Salt")).toHaveClass(/passing/);
  await expect(tab("Zampanò")).toHaveCount(0);
  await expect(tab("Rain")).not.toHaveClass(/passing/); // open before: untouched
  // Double-clicked, it stays.
  await tab("Salt").locator(".tab-name").dblclick();
  await expect(tab("Salt")).not.toHaveClass(/passing/);

  // Up and Down go through the matches, keeping the focus in the list.
  await input.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".vf-match.current")).toHaveCount(1);
  await expect(page.locator("#vault-find-results")).toBeFocused();

  // The list keeps up with typing in an open Work.
  await tab("Rain").locator(".tab-name").click();
  await endOf(page, "The end.");
  await page.keyboard.type(" A lighthouse.");
  await expect(summary).toHaveText("3 matches in 3 Works");
  await expect(group("Rain").locator(".vf-chapter")).toHaveText("Three");
  await page.screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/find-in-vault.png` : undefined });

  // Open with Find and replace: an ordinary tab, Find showing the same search, for Replace all there.
  await group("Zampanò").locator(".vf-open-find").click();
  await expect(tab("Zampanò")).not.toHaveClass(/passing/);
  await expect(page.locator("#find-bar")).toBeVisible();
  await expect(page.locator("#find-input")).toHaveValue("lighthouse");
  await expect(page.locator("#find-replace-row")).toBeVisible();

  // Esc: the Works come back; the search is still there next time.
  await input.focus();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(page.locator("#works")).toBeVisible();
  await page.locator("#open-find-in-vault").click();
  await expect(input).toHaveValue("lighthouse");
  await expect(summary).toHaveText("3 matches in 3 Works");

  // The button again, while finding: it closes, as Esc does.
  await page.locator("#open-find-in-vault").click();
  await expect(panel).toBeHidden();
  await expect(page.locator("#works")).toBeVisible();

});

test("a Vault theme wins over the built-in colours it starts from", async ({ page }) => {
  await seed(page, (vault) => {
    vault.themes["night.css"] = { name: "Night", dark: true, css: "/* Theme: Night, dark */\n:root { --bg: rgb(1, 2, 3); --text-width: 30em; }" };
    vault.settings.theme = "vault:night.css";
  });
  await page.goto("/");
  await expect(line(page, "She walked home.")).toBeVisible();
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-theme", "dark");
  // The built-in dark colours use a more specific selector; the layer lets the theme win anyway.
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(1, 2, 3)");
  // Colours the theme leaves alone come from the built-in dark theme.
  const text = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--text").trim());
  expect(text).toBe("#e8e4dc");
  const width = await page.locator(".cm-content").first().evaluate((el) => getComputedStyle(el).maxWidth);
  expect(width).toBe(`${30 * 17}px`);
  // The cursor follows the text's colour, not CodeMirror's black (issue #4).
  await expect(page.locator(".cm-content").first()).toHaveCSS("caret-color", "rgb(232, 228, 220)");
});

test("a Vault theme changed anywhere (another editor, another Device) is applied again", async ({ page }) => {
  await seed(page, (vault) => {
    vault.themes["night.css"] = { name: "Night", dark: true, css: "/* Theme: Night, dark */\n:root { --bg: rgb(1, 2, 3); }" };
    vault.settings.theme = "vault:night.css";
  });
  await page.goto("/");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(1, 2, 3)");
  // Rust notices the themes folder changed, and says so.
  await onBackend(page, (b) => {
    b.vault.themes["night.css"].css = "/* Theme: Night, dark */\n:root { --bg: rgb(4, 5, 6); }";
    b.emit("themes-changed");
  });
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(4, 5, 6)");
});

test("what Rust's timer says about a Work is shown: a save that failed, and the Work trashed on another Device", async ({ app }) => {
  /** Rust's `work-status` about Rain: its state as it is, with `change`. */
  const status = (change: Partial<WorkState>) => onBackend(app, (b, change) => {
    const state: WorkState = {
      len: b.vault.texts.Rain.length, patches: [], burst: null, saveError: null, textFileProblem: null, recoveryProblem: null,
      outside: 0, tookIn: null, syncProblem: null, moved: null, styleNotice: null, changes: b.vault.changes, notices: 0,
      highlights: null, tints: null, dismissed: null,
    };
    b.emit("work-status", { id: "Rain", state: { ...state, ...change } });
  }, change);

  await status({ saveError: "The disk is full." });
  await expect(app.locator("#status")).toHaveText("The disk is full.");
  await status({});
  await expect(app.locator("#status")).toBeHidden();

  await status({ moved: { kind: "trashed", db: ".trash/Rain.db" } });
  const moved = app.locator("#moved");
  await expect(moved).toContainText("Rain was moved to the trash on another Device.");
  await moved.getByRole("button", { name: "Restore it" }).click();
  await expect(moved).toBeHidden();
  expect(await onBackend(app, (b) => b.calls("restore_open"))).toEqual([{ id: "Rain" }]);
});

for (const [theme, caret] of [["dark", "rgb(232, 228, 220)"], ["vault:ember.css", "rgb(240, 120, 40)"]]) {
  test(`the writing cursor is the text's colour in dark mode, and a theme can colour it (${theme})`, async ({ page }) => {
    await seed(page, (vault, theme) => {
      vault.themes["ember.css"] = { name: "Ember", dark: true, css: "/* Theme: Ember, dark */\n:root { --cursor: rgb(240, 120, 40); }" };
      vault.settings.theme = theme;
    }, theme);
    await page.goto("/");
    await expect(line(page, "She walked home.")).toBeVisible();
    await expect(page.locator(".cm-content").first()).toHaveCSS("caret-color", caret);
  });
}

test("Settings shows the App version, and an update found is saved for, downloaded and installed", async ({ app }) => {
  await onBackend(app, (b) => {
    b.vault.update = { kind: "available", current: "0.1.2", version: "0.2.0" };
  });
  await app.locator("#open-settings").click();
  await app.locator("#settings-tab-app").click();
  await expect(app.locator("#app-version")).toHaveText("Wrtier 0.1.2");
  await app.locator("#check-updates").click();

  const dialog = app.locator("#update");
  await expect(app.locator("#update-message")).toHaveText("Version 0.2.0 is available (you have 0.1.2).");
  // The check is over: no moving bar until a download starts.
  await expect(app.locator("#update-progress")).toBeHidden();
  await expect(app.locator("#update-close")).toHaveText("Not now");
  await app.locator("#update-whats-new").click();
  await app.locator("#update-install").click();
  await expect(app.locator("#update-message")).toHaveText("Starting the new version…");
  await expect(dialog).toBeVisible();

  // Everything typed is saved before the download, and the version asked for is the one shown.
  const calls = await onBackend(app, (b) => b.log.map((e) => e.cmd));
  expect(await onBackend(app, (b) => b.calls("open_release_page"))).toContainEqual({ version: "0.2.0" });
  expect(await onBackend(app, (b) => b.calls("install_update"))).toContainEqual({ version: "0.2.0" });
  expect(calls.lastIndexOf("app_hidden")).toBeLessThan(calls.lastIndexOf("install_update"));
});

test("with no newer version, the dialog says so and offers nothing to install", async ({ app }) => {
  await app.locator("#open-settings").click();
  await app.locator("#settings-tab-app").click();
  await app.locator("#check-updates").click();
  await expect(app.locator("#update-message")).toHaveText("You have the newest version (0.1.2).");
  await expect(app.locator("#update-progress")).toBeHidden(); // the check is over: nothing moving
  await expect(app.locator("#update-install")).toBeHidden();
  await expect(app.locator("#update-whats-new-row")).toBeHidden();
  await app.locator("#update-close").click();
  await expect(app.locator("#update")).toBeHidden();
});

test("the update's download shows each step of its progress, from the first, sent as it starts", async ({ app }) => {
  await onBackend(app, (b) => {
    b.vault.update = { kind: "available", current: "0.1.2", version: "0.2.0" };
    // As update.rs does, the first progress comes at once; the rest come as the test sends them,
    // and the download ends when the test says.
    b.handle("install_update", () => {
      b.emit("update-progress", { done: 0, total: 4 * 1024 * 1024 });
      return new Promise((finish) => {
        (window as unknown as { __downloaded: () => void }).__downloaded = () => finish({ kind: "restarting" });
      });
    });
  });
  await app.locator("#open-settings").click();
  await app.locator("#settings-tab-app").click();
  await app.locator("#check-updates").click();
  await app.locator("#update-install").click();

  const message = app.locator("#update-message");
  const bar = app.locator("#update-progress");
  await expect(message).toHaveText("Downloading… 0.0 of 4.0 MB");
  await expect(bar).toBeVisible();
  await expect(bar).toHaveJSProperty("max", 4 * 1024 * 1024);
  await onBackend(app, (b) => b.emit("update-progress", { done: 1024 * 1024, total: 4 * 1024 * 1024 }));
  await expect(message).toHaveText("Downloading… 1.0 of 4.0 MB");
  await expect(bar).toHaveJSProperty("value", 1024 * 1024);
  // A server that doesn't say the size: a bar that only moves.
  await onBackend(app, (b) => b.emit("update-progress", { done: 2 * 1024 * 1024, total: null }));
  await expect(message).toHaveText("Downloading… 2.0 MB");
  await expect(bar).not.toHaveAttribute("value");
  await onBackend(app, (b) => b.emit("update-progress", { done: 4 * 1024 * 1024, total: 4 * 1024 * 1024 }));
  await expect(message).toHaveText(/^Installing…/);
  await app.evaluate(() => (window as unknown as { __downloaded: () => void }).__downloaded());
  await expect(message).toHaveText("Starting the new version…");
});

test("Uninstall names writing that would be lost, saves first, and only goes on when confirmed", async ({ app }) => {
  await onBackend(app, (b) => {
    b.vault.uninstallCheck = { problem: null, unsaved: [{ vault: "C:/Fake Vault", work: "Rain" }] };
  });
  await app.locator("#open-settings").click();
  await app.locator("#settings-tab-app").click();
  await app.locator("#open-uninstall").click();
  const dialog = app.locator("#uninstall");
  await expect(app.locator("#uninstall-unsaved-list")).toHaveText("Rain (in C:/Fake Vault)");
  await expect(app.locator("#uninstall-go")).toHaveText("Uninstall anyway");

  // Cancel changes nothing.
  await app.locator("#uninstall-cancel").click();
  await expect(dialog).toBeHidden();
  const cmds = () => onBackend(app, (b) => b.log.map((e) => e.cmd));
  expect(await cmds()).not.toContain("uninstall");

  await app.locator("#open-uninstall").click();
  await app.locator("#uninstall-go").click();
  await expect.poll(cmds).toContain("uninstall");
  const log = await cmds();
  expect(log.lastIndexOf("app_hidden")).toBeLessThan(log.lastIndexOf("uninstall"));
});

test("Uninstall says why when the app can't delete itself, and offers no button", async ({ app }) => {
  await onBackend(app, (b) => {
    b.vault.uninstallCheck = { problem: "The app can't change its own folder.", unsaved: [] };
  });
  await app.locator("#open-settings").click();
  await app.locator("#settings-tab-app").click();
  await app.locator("#open-uninstall").click();
  await expect(app.locator("#uninstall-error")).toHaveText("The app can't change its own folder.");
  await expect(app.locator("#uninstall-go")).toBeHidden();
  await expect(app.locator("#uninstall-unsaved")).toBeHidden();
});

test("Settings has its tabs, and opens again on the one last shown", async ({ app }) => {
  const dialog = app.locator("#settings");
  await app.locator("#open-settings").click();
  await expect(app.locator("#settings-tab-editor")).toHaveAttribute("aria-selected", "true");
  await expect(app.locator("#settings-editor")).toBeVisible();
  await expect(app.locator("#settings-vault")).toBeHidden();
  // Switching tabs never resizes the dialog.
  const height = (await dialog.boundingBox())!.height;
  await app.locator("#settings-tab-shortcuts").click();
  await expect(app.locator("#shortcuts-list h3").first()).toBeVisible();
  await app.locator("#settings-tab-reviewers").focus();
  await app.keyboard.press("ArrowRight");
  await expect(app.locator("#settings-tab-vault")).toBeFocused();
  await expect(app.locator("#settings-vault")).toBeVisible();
  expect((await dialog.boundingBox())!.height).toBe(height);
  await app.locator("#settings button[value=done]").click();
  await expect(dialog).toBeHidden();
  await app.locator("#open-settings").click();
  await expect(app.locator("#settings-vault")).toBeVisible();
});

test("a setting only on this device shows what the others use, and unticking goes back to that", async ({ app }) => {
  await app.locator("#open-settings").click();
  const other = app.locator("#font-size-other");
  await expect(other).toBeHidden();
  await app.locator("#font-size-here").check();
  await expect(other).toHaveText("Other devices: 17");
  await app.locator("#font-size").fill("20");
  await app.locator("#font-size").press("Tab");
  await expect(other).toHaveText("Other devices: 17");
  const asked = () => onBackend(app, (b) => b.log.filter((e) => e.cmd.startsWith("set_setting")).map((e) => [e.cmd, e.args]));
  expect(await asked()).toContainEqual(["set_setting", { name: "fontSize", value: "20", here: true }]);
  // Unticking: back on the shared 17, without setting it for every device.
  await app.locator("#font-size-here").uncheck();
  await expect(other).toBeHidden();
  await expect(app.locator("#font-size")).toHaveValue("17");
  expect(await asked()).toContainEqual(["set_setting_here", { name: "fontSize", here: false }]);
  expect(await asked()).not.toContainEqual(["set_setting", { name: "fontSize", value: "20", here: false }]);
});

test("with no Vault open, Settings has only the App tab", async ({ page }) => {
  await seed(page, (vault) => {
    vault.lastVault = null;
  });
  await page.goto("/");
  await page.locator("#open-settings").click();
  await expect(page.locator("#settings-app")).toBeVisible();
  await expect(page.locator("#settings-tabs")).toBeHidden();
  await expect(page.locator("#settings-editor")).toBeHidden();
  await expect(page.locator("#check-updates")).toBeVisible();
  const cmds = await onBackend(page, (b) => b.log.map((e) => e.cmd));
  expect(cmds).not.toContain("get_settings");
});

test("a Sync problem from a newer version of the app offers Check for updates", async ({ page }) => {
  await seed(page, (vault) => {
    vault.problems = [
      { path: "Future.db", reason: "made by a newer version of the app", newer: true },
    ];
  });
  await page.goto("/");
  const problems = page.locator("#problems");
  await expect(problems).toContainText("Future.db: made by a newer version of the app");
  await problems.getByRole("button", { name: "Check for updates…" }).click();
  await expect(page.locator("#update-message")).toHaveText("You have the newest version (0.1.2).");
});

test("without the system's frame, the app is its own title bar", async ({ page }) => {
  await seed(page, (vault) => {
    vault.window!.decorated = false;
  });
  await page.goto("/");
  await expect(line(page, "She walked home.")).toBeVisible();
  const window = () => onBackend(page, (b) => b.vault.window!);
  await expect(page.locator("#window-controls")).toBeVisible();
  // The window's title is the page's.
  await expect.poll(async () => (await window()).title).toBe(await page.title());
  expect(await page.title()).toMatch(/^Rain – /);

  // The middle button maximizes, and then restores.
  const maximize = page.locator("#window-maximize");
  await expect(maximize).toHaveAttribute("title", "Maximize");
  await maximize.click();
  expect((await window()).maximized).toBe(true);
  await expect(maximize).toHaveAttribute("title", "Restore");
  await expect(page.locator("body")).toHaveClass(/window-maximized/);
  // Restored some other way (the system's own keys): the button follows.
  await onBackend(page, (b) => b.window.toggleMaximize());
  await expect(maximize).toHaveAttribute("title", "Maximize");

  // A press on the tab row, not on anything in it, moves the window; a double click maximizes it.
  await page.locator("#tabrow").dispatchEvent("mousedown", { button: 0, detail: 1 });
  await expect.poll(async () => (await window()).drags).toBe(1);
  await page.locator("#tabrow").dispatchEvent("mousedown", { button: 0, detail: 2 });
  await expect(maximize).toHaveAttribute("title", "Restore");
  // A press on a tab moves nothing.
  await page.locator("#tabrow .tab").first().dispatchEvent("mousedown", { button: 0, detail: 1 });

  await page.locator("#window-minimize").click();
  await page.locator("#window-close").click();
  expect(await window()).toMatchObject({ drags: 1, minimized: true, closed: true });
});

test("on Android, the Vault needs All files access and is chosen in the app's folder browser", async ({ page }) => {
  // Android fills the screen: there's no window to frame.
  await seed(page, (vault) => {
    vault.window = null;
  });
  // MainActivity.kt's bridge, without "All files access" at first.
  await page.addInitScript(() => {
    const w = window as any;
    w.__access = false;
    w.__settingsOpened = 0;
    w.WrtierAndroid = {
      hasAllFilesAccess: () => w.__access,
      openAllFilesAccessSettings: () => w.__settingsOpened++,
      openAppInfo: () => {},
      sharedStorage: () => "/storage/emulated/0",
    };
  });
  await page.goto("/");

  // The last Vault waits for the access; the dialog opens the switch in Settings.
  const access = page.locator("#files-access");
  await expect(access).toBeVisible();
  await page.locator("#files-access-open").click();
  expect(await page.evaluate(() => (window as any).__settingsOpened)).toBe(1);
  // Coming back with the switch on carries on by itself.
  await page.evaluate(() => {
    (window as any).__access = true;
    window.dispatchEvent(new Event("focus"));
  });
  await expect(access).toBeHidden();
  await expect(line(page, "She walked home.")).toBeVisible();

  // The folder browser, from Manage Vaults' Open a folder as a Vault: shared storage, Syncthing
  // folders and Vaults marked, into a Vault.
  await page.locator("#choose-vault").click();
  await page.locator("#menu button", { hasText: "Manage Vaults…" }).click();
  await page.locator("#open-vault-browse").click();
  const folders = page.locator("#folders");
  await expect(page.locator("#folders-path")).toHaveText("Phone storage");
  await expect(folders.locator(".folder-row")).toHaveText(["Download", "SyncSyncthing folder"]);
  await folders.locator(".folder-row", { hasText: "Sync" }).click();
  await expect(page.locator("#folders-path")).toHaveText("Sync");
  await expect(folders.locator(".folder-row")).toHaveText(["↑ Up", "NovelsVault"]);
  await folders.locator(".folder-row", { hasText: "Novels" }).click();
  await expect(page.locator("#folders-use")).toHaveText("Open this Vault");
  await page.locator("#folders-use").click();
  await expect(folders).toBeHidden();
  await expect(page.locator("#open-vault-path")).toHaveText("/storage/emulated/0/Sync/Novels");
  await page.locator("#open-vault-open").click();
  await expect(page.locator("#vaults")).toBeHidden();
  await expect.poll(() => onBackend(page, (b) => b.calls("open_vault").length)).toBe(2);
  const opened = await onBackend(page, (b) => b.calls("open_vault").map((call) => call.path));
  expect(opened).toEqual(["C:/Fake Vault", "/storage/emulated/0/Sync/Novels"]);
});

test("a Chapter of another Work is included, read-only, and counted", async ({ app }) => {
  await endOf(app, "She walked home.");
  // Right-click the other Work in the Vault: include it in the Work in front, one Chapter.
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Include in Rain…" }).click();
  await app.locator("#menu button", { hasText: "Chapter: The Navidson Record" }).click();
  // The editor sent the character as a paste, then what it includes.
  await expect.poll(async () => (await ops(app)).find((op) => op.op === "include")).toMatchObject({ work: "Zampanò", chapter: 52 });
  expect(await textOf(app)).toContain("She walked home.\n\uFFFC\n");
  // It shows as a block with the included text, under a bar naming it.
  const block = app.locator(".cm-inclusion");
  await expect(block.locator(".cm-inclusion-label")).toHaveText("Zampanò: The Navidson Record");
  await expect(block.locator(".cm-inclusion-text")).toContainText("a quarter inch more inside than out");
  await expect(app.locator("#counts")).toContainText("(12 included)");
  // Its bar counts its Words, title and all.
  await expect(block.locator(".cm-inclusion-words")).toHaveText("12 words");
  // In the Chapter list it's a Chapter of its own, between One and Two, marked as included; its Words don't count its title.
  await expect(app.locator("#chapters-list li.included")).toContainText("The Navidson Record");
  await expect(app.locator("#chapters-list li.included .chapter-words")).toHaveText("9");
  await expect(app.locator("#chapters-list li[data-index] .chapter-title")).toHaveText(["One", "The Navidson Record", "Two", "Three"]);
  await app.screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/inclusion.png` : undefined });
  // Typing before it moves it along; it's still there and still one character.
  await endOf(app, "The rain had stopped.");
  await app.keyboard.type(" Still.");
  await expect(block.locator(".cm-inclusion-label")).toBeVisible();
  // Folded, only the bar shows.
  await block.locator(".cm-inclusion-fold").click();
  await expect(block.locator(".cm-inclusion-text")).toHaveCount(0);
  // "Go to" opens the Work it includes.
  await block.locator(".cm-inclusion-go").click();
  await expect.poll(() => onBackend(app, (b) => b.calls("open_work").some((call) => call.id === "Zampanò"))).toBe(true);
  await app.screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/goto.png` : undefined });
});

test("an Image's Past pictures are listed under it, used again or deleted for good", async ({ app }) => {
  await endOf(app, "She walked home.");
  await app.keyboard.press("Control+Alt+i");
  await app.locator("#panel-toggle").click();
  await app.locator("#panel-tab-images").click();
  await expect(app.locator(".image-row .image-title")).toHaveText("map.png");
  await expect(app.locator(".image-past-toggle")).toHaveCount(0); // none yet
  // Another picture by the same name: replaced, and the first is a Past picture.
  await app.locator("#images-list").getByRole("button", { name: "Insert Image…" }).click();
  await app.locator("#image-clash button[value=replace]").click();
  const toggle = app.locator(".image-past-toggle");
  await expect(toggle).toHaveText(/▸ 1 Past picture/);
  await toggle.click();
  await expect(app.locator(".image-past-row")).toHaveCount(1);
  await expect(app.locator(".image-past-row img")).toHaveCount(1);
  // Used again: the Image has it once more, and the one it had is the Past picture now.
  const first = "1".padStart(64, "0");
  await app.locator(".image-past-row").getByRole("button", { name: "Use this one" }).click();
  await expect.poll(() => onBackend(app, (b) => b.vault.images.Rain["map.png"].hash)).toBe(first);
  const second = "2".padStart(64, "0");
  await expect(app.locator(".image-past-row")).toHaveAttribute("data-hash", second);
  // Deleted for good, after asking.
  await app.locator(".image-past-row").getByRole("button", { name: "Delete" }).click();
  await app.locator("#ask-confirm-yes", { hasText: "Delete for good" }).click();
  await expect(app.locator(".image-past-toggle")).toHaveCount(0);
  const asked = await onBackend(app, (b) => b.calls("delete_past_pictures").map((call) => call.hashes));
  expect(asked).toEqual([[second]]);
});

test("a click after an Inclusion lands on the line clicked", async ({ app }) => {
  await endOf(app, "She walked home.");
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Include in Rain…" }).click();
  await app.locator("#menu button", { hasText: "Chapter: The Navidson Record" }).click();
  await expect(app.locator(".cm-inclusion-text")).toContainText("a quarter inch more inside than out");
  // The editor knows how tall the Inclusion is, margins and all: each line below is where it
  // shows, so a click in the middle of one puts the cursor on it.
  for (const text of ["Morning came slowly.", "The end."]) {
    const box = (await line(app, text).boundingBox())!;
    await app.mouse.click(box.x + 30, box.y + box.height / 2);
    await expect.poll(() => app.evaluate(() => {
      const node = window.getSelection()?.anchorNode;
      const el = node instanceof Element ? node : node?.parentElement;
      return el?.closest(".cm-line")?.textContent ?? "";
    })).toBe(text);
  }
});

test.describe("at phone width", () => {
  test.use({ viewport: { width: 412, height: 860 } });

  test("one screen at a time, with the bar at the bottom and the toolbar under the text", async ({ app }) => {
    const bar = app.locator("#phone-bar");
    const screen = (name: string) => bar.locator(`[data-screen="${name}"]`);
    // A Work was open last time: writing, with the toolbar; the other parts aren't on screen.
    await expect(screen("write")).toHaveAttribute("aria-current", "page");
    await expect(app.locator("#write-toolbar")).toBeVisible();
    await expect(app.locator("#sidebar")).toBeHidden();
    await expect(app.locator("#side-panel")).toBeHidden();

    // The toolbar does what the keys do, and the keyboard stays where it was.
    await selectLine(app, "She walked home.");
    await app.locator('#write-toolbar [data-command="strong"]').click();
    await expect.poll(() => textOf(app)).toContain("*She walked home.*");
    await expect(app.locator("#panes .cm-content")).toBeFocused();

    // Comment: a new Comment on the selection, on the Comments screen.
    await selectLine(app, "Morning came slowly.");
    await app.locator('#write-toolbar [data-command="addComment"]').click();
    await expect(screen("comments")).toHaveAttribute("aria-current", "page");
    await expect(app.locator("#comments-new")).toBeVisible();

    // Works: the Vault; opening a Work goes back to writing.
    await screen("works").click();
    await expect(app.locator("#sidebar")).toBeVisible();
    await expect(app.locator("#app > main")).toBeHidden();
    await app.locator("#works").getByText("Rain").click();
    await expect(screen("write")).toHaveAttribute("aria-current", "page");

    // The Chapter list is a sheet, from the tab row's ⌄ menu; a Chapter goes there and closes it.
    await fromTabMenu(app, "Chapters");
    await expect(app.locator("#chapters-sheet")).toBeVisible();
    await app.locator("#chapters-list li", { hasText: "Three" }).click();
    await expect(app.locator("#chapters-sheet")).toBeHidden();

    // With the keyboard open (Android says so), the bar makes room for the writing.
    await app.evaluate(() => document.documentElement.classList.add("keyboard-open"));
    await expect(bar).toBeHidden();
    await expect(app.locator("#write-toolbar")).toBeVisible();
  });
});

test("an Export with an Inclusion that can't be shown asks first", async ({ app }) => {
  await onBackend(app, (b) => {
    b.vault.missingInclusions = ["Zampanò: Zampanò is in the trash."];
  });
  const exported = () => onBackend(app, (b) => b.calls("export_pdf").length);
  const exportRain = async () => {
    await app.locator("#works li.work-entry", { hasText: "Rain" }).click({ button: "right" });
    await app.locator("#menu button", { hasText: "Export PDF…" }).click();
  };
  await exportRain();
  await expect(app.locator("#ask-confirm-text")).toContainText("One Inclusion can't be shown: Zampanò: Zampanò is in the trash.");
  await app.locator("#ask-confirm button", { hasText: "Cancel" }).click();
  expect(await exported()).toBe(0);
  await exportRain();
  await app.locator("#ask-confirm-yes", { hasText: "Export anyway" }).click();
  await expect.poll(exported).toBe(1);
});

test("a Footnote is written at the cursor, folds to its number, and lists in the Footnotes tab", async ({ app }) => {
  await endOf(app, "She walked home.");
  // No Footnotes yet: no tab for them.
  await expect(app.locator("#panel-tab-footnotes")).toBeHidden();
  await app.keyboard.press("Control+Alt+f");
  await app.keyboard.type("In the rain.");
  // Open while the cursor is in it: its number, then its text.
  await expect(app.locator(".cm-tp-footnote-open")).toHaveText("1");
  await expect(app.locator(".cm-tp-footnote")).toHaveText("In the rain.");
  // The cursor leaves: folded to its number, the sentence reading on.
  await app.keyboard.press("Control+Home");
  await expect(app.locator(".cm-tp-footnote")).toHaveCount(0);
  await expect(app.locator(".cm-tp-footnote-mark")).toHaveText("1");
  // The Footnotes tab is offered now, and lists it.
  await app.locator("#panel-toggle").click();
  await app.locator("#panel-tab-footnotes").click();
  await expect(app.locator(".footnote-row")).toContainText("In the rain.");
  // Clicking it puts the cursor in it: open again.
  await app.locator(".footnote-row").click();
  await expect(app.locator(".cm-tp-footnote")).toHaveText("In the rain.");
});

test("the Footnotes tab, while hidden, draws nothing as the Work settles, and catches up once when shown", async ({ page }) => {
  await seed(page, (vault) => {
    vault.texts.Rain = vault.texts.Rain.replace("She walked home.", "She walked home.#footnote[In the rain.]");
  });
  await page.goto("/");
  await expect(line(page, "The end.")).toBeVisible();
  await page.locator("#panel-toggle").click();
  await page.locator("#panel-tab-footnotes").click();
  await expect(page.locator(".footnote-row")).toHaveCount(1);
  // Another tab in front: the Footnotes tab is hidden. Each time its list is drawn, it's counted
  // (a drawing changes the list's children in one go: one call of the observer).
  await page.locator("#panel-tab-comments").click();
  await page.evaluate(() => {
    const w = window as unknown as { draws: number };
    w.draws = 0;
    new MutationObserver(() => w.draws++).observe(document.getElementById("footnotes-list")!, { childList: true });
  });
  const draws = () => page.evaluate(() => (window as unknown as { draws: number }).draws);
  // A second Footnote: the count line counts its Words once the Work settles.
  const counted = await page.locator("#counts").textContent();
  await endOf(page, "The end.");
  await page.keyboard.press("Control+Alt+f");
  await page.keyboard.type("Or was it.");
  await expect(page.locator("#counts")).not.toHaveText(counted ?? "");
  await page.waitForTimeout(500); // past any later timer of the tab's own
  expect(await draws()).toBe(0);
  // Shown: drawn once, with both.
  await page.locator("#panel-tab-footnotes").click();
  await expect(page.locator(".footnote-row")).toHaveCount(2);
  await page.waitForTimeout(500);
  expect(await draws()).toBe(1);
});

test("the Footnotes tab, while hidden, asks Rust nothing as the Work settles, and is still offered", async ({ page }) => {
  // A Work with an Inclusion may have Detached annotations: the tab, shown, asks Rust for them.
  await seed(page, (vault) => {
    vault.texts.Rain = vault.texts.Rain.replace("She walked home.", "She walked home.#footnote[In the rain.]\n\n￼");
    vault.included.Rain = [{ work: "Zampanò", chapter: null }];
  });
  await page.goto("/");
  await expect(page.locator(".cm-inclusion")).toBeVisible();
  await page.locator("#panel-toggle").click();
  await page.locator("#panel-tab-footnotes").click();
  await expect(page.locator(".footnote-row")).toHaveCount(1);
  await page.locator("#panel-tab-comments").click();
  const asked = () => onBackend(page, (b) => b.calls("detached_annotations").length);
  const before = await asked();
  const counted = await page.locator("#counts").textContent();
  await endOf(page, "The end.");
  await page.keyboard.type(" Or was it.");
  await expect(page.locator("#counts")).not.toHaveText(counted ?? "");
  await page.waitForTimeout(500); // past any later timer of the tab's own
  expect(await asked()).toBe(before);
  await expect(page.locator("#panel-tab-footnotes")).toBeVisible();
  // Shown: it catches up, asking once.
  await page.locator("#panel-tab-footnotes").click();
  await expect.poll(asked).toBe(before + 1);
});

test("an Image is inserted on a line of its own, shown as its picture, and listed in the Images tab", async ({ app }) => {
  await endOf(app, "She walked home.");
  // No Images yet: no tab for them.
  await expect(app.locator("#panel-tab-images")).toBeHidden();
  await app.keyboard.press("Control+Alt+i");
  await expect.poll(() => onBackend(app, (b) => b.vault.texts.Rain)).toContain('She walked home.\n#image("map.png")\n');
  // While the cursor's on it, the markup; once it leaves, the picture with its name.
  await app.keyboard.press("Control+Home");
  await expect(app.locator(".cm-image-block img")).toHaveCount(1);
  await expect(app.locator(".cm-image-name")).toHaveText("map.png");
  // The Images tab is offered now, and lists it, used once.
  await app.locator("#panel-toggle").click();
  await app.locator("#panel-tab-images").click();
  await expect(app.locator(".image-row .image-title")).toHaveText("map.png");
  await expect(app.locator(".image-row .image-facts")).toContainText("used once");
  // Clicking low down on the picture puts the cursor on its line (not on the line the click
  // would hit if the picture weren't there): its markup shows.
  const box = (await app.locator(".cm-image-block img").boundingBox())!;
  await app.mouse.click(box.x + box.width / 2, box.y + box.height - 5);
  await expect(app.locator(".cm-image-block")).toHaveCount(0);
  await expect(app.locator(".cm-line").filter({ hasText: '#image("map.png")' })).toHaveCount(1);
  await app.keyboard.press("Control+Home");
  await expect(app.locator(".cm-image-block img")).toHaveCount(1);
  // "Go to" puts the cursor in its name: the markup shows again.
  await app.locator(".image-row").getByRole("button", { name: "Go to" }).click();
  await expect(app.locator(".cm-image-block")).toHaveCount(0);
});

test("a picture file dragged onto the text from the system becomes an Image where it's dropped", async ({ app }) => {
  const target = line(app, "She walked home.");
  const box = (await target.boundingBox())!;
  // Dropped just past the end of the line: a PNG file's first bytes are enough to be one.
  await target.evaluate((el, at) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])], "Café map.png", { type: "image/png" }));
    el.dispatchEvent(new DragEvent("drop", { dataTransfer: data, clientX: at.x, clientY: at.y, bubbles: true, cancelable: true }));
  }, { x: box.x + box.width - 2, y: box.y + box.height / 2 });
  await expect.poll(() => textOf(app)).toContain('She walked home.\n#image("Café map.png")');
  const sent = await onBackend(app, (b) => b.calls("keep_image_bytes").map((call) => ({ work: call.work, name: call.name, size: call.bytes.length })));
  expect(sent).toEqual([{ work: "Rain", name: "Café map.png", size: 11 }]);
  expect(await onBackend(app, (b) => b.vault.images.Rain["café map.png"]?.name)).toBe("Café map.png");
});

test("included text is annotated: the note is kept here and numbered in the text", async ({ app }) => {
  await endOf(app, "She walked home.");
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Include in Rain…" }).click();
  await app.locator("#menu button", { hasText: "Chapter: The Navidson Record" }).click();
  const text = app.locator(".cm-inclusion-text p", { hasText: "quarter inch" });
  await expect(text).toBeVisible();
  // Select "quarter inch" in it, then Insert footnote's key: an Annotation.
  await text.evaluate((p) => {
    const node = p.firstChild!;
    const start = node.textContent!.indexOf("quarter inch");
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + "quarter inch".length);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
    (p.closest(".cm-inclusion") as HTMLElement).focus();
  });
  await app.keyboard.press("Control+Alt+f");
  const dialog = app.locator("dialog.annotation-dialog");
  await expect(dialog).toContainText("Annotation on “quarter inch”");
  await dialog.locator(".cm-content").click();
  await app.keyboard.type("Truant measured it twice.");
  await dialog.locator("button", { hasText: "Annotate" }).click();
  const sent = await onBackend(app, (b) => b.calls("annotate")[0]);
  expect(sent).toMatchObject({ id: "Rain", from: 23 + "It measured a ".length, to: 23 + "It measured a quarter inch".length, body: "Truant measured it twice." });
  // Its number follows what it covers, which is marked.
  await expect(app.locator(".cm-inclusion .cm-incl-annotation")).toHaveAttribute("data-n", "1");
  await expect(app.locator(".cm-inclusion .cm-annotated")).toHaveText("quarter inch");
  // Opened from its number, changed.
  await app.locator(".cm-inclusion .cm-incl-annotation").click();
  await expect(dialog).toBeVisible();
  await dialog.locator(".cm-content").click();
  await app.keyboard.press("Control+End");
  await app.keyboard.type(" Then again.");
  await dialog.locator("button", { hasText: "Save" }).click();
  await expect.poll(() => onBackend(app, (b) => b.calls("set_annotation")[0]?.body)).toBe("Truant measured it twice. Then again.");
  // Listed in the Footnotes tab as this Work's.
  await app.locator("#panel-toggle").click();
  await app.locator("#panel-tab-footnotes").click();
  await expect(app.locator(".footnote-row.annotation.mine")).toContainText("Then again.");
});

test("a Comment on included text is kept in the Work it comes from, and shown here", async ({ app }) => {
  await endOf(app, "She walked home.");
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Include in Rain…" }).click();
  await app.locator("#menu button", { hasText: "Chapter: The Navidson Record" }).click();
  const text = app.locator(".cm-inclusion-text p", { hasText: "quarter inch" });
  await expect(text).toBeVisible();
  // A double-click selects a word in it (the editor doesn't take the selection back).
  const where = (words: string) => text.evaluate((p, words) => {
    const node = p.firstChild!;
    const start = node.textContent!.indexOf(words);
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + words.length);
    return JSON.parse(JSON.stringify(range.getBoundingClientRect()));
  }, words);
  const measured = await where("measured");
  await app.mouse.dblclick(measured.x + measured.width / 2, measured.y + measured.height / 2);
  await expect.poll(() => app.evaluate(() => getSelection()!.toString().trim())).toBe("measured");
  // Drag across "quarter inch" to select it, the way the Author would, then right-click it.
  const box = await where("quarter inch");
  const y = box.y + box.height / 2;
  await app.mouse.move(box.x + 1, y);
  await app.mouse.down();
  await app.mouse.move(box.x + box.width / 2, y, { steps: 5 });
  await app.mouse.move(box.x + box.width + 1, y, { steps: 5 });
  await app.mouse.up();
  await expect.poll(() => app.evaluate(() => getSelection()!.toString())).toBe("quarter inch");
  await app.mouse.click(box.x + box.width / 2, y, { button: "right" });
  await app.locator("#menu button", { hasText: "Add Comment" }).click({ timeout: 5000 });
  await expect(app.locator("#comments-new")).toContainText("kept in Zampanò");
  await app.locator("#comments-new textarea").fill("How much, exactly?");
  await app.locator("#comments-new button", { hasText: "Save" }).click();
  // It went to the included Work, at the selection in the shown text ("= The Navidson Record\n\n" is 23).
  const sent = await onBackend(app, (b) => b.calls("comment_on_inclusion")[0]);
  expect(sent).toMatchObject({ id: "Rain", from: 23 + "It measured a ".length, to: 23 + "It measured a quarter inch".length, body: "How much, exactly?" });
  // Shown on the Inclusion, and in the Comments panel under the Inclusion.
  await expect(app.locator(".cm-inclusion .cm-comment")).toHaveText("quarter inch");
  await expect(app.locator(".comments-included-heading .comments-section-title")).toHaveText("In Zampanò: The Navidson Record");
  const card = app.locator(".comment-card", { hasText: "How much, exactly?" });
  await expect(card).toBeVisible();
  await expect(app.locator("#counts")).toContainText("(12 included)");
  await expect(app.locator("#chapters-list li.included")).toBeVisible();
  await app.screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/comment.png` : undefined });
  // A Reply from here goes to Zampanò too.
  await card.getByRole("button", { name: "Reply" }).click();
  await card.locator("textarea").fill("A quarter inch.");
  await card.locator("button", { hasText: "Reply" }).click(); // the form's own, its name written on it
  await expect.poll(() => onBackend(app, (b) => b.calls("comment_in")[0]?.work)).toBe("Zampanò");
  await expect(card).toContainText("A quarter inch.");
});

test("an included Work changed elsewhere shows its change and its Comments, and only what changed is sent again", async ({ app }) => {
  await endOf(app, "She walked home.");
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Include in Rain…" }).click();
  await app.locator("#menu button", { hasText: "Chapter: The Navidson Record" }).click();
  const block = app.locator(".cm-inclusion");
  await expect(block.locator(".cm-inclusion-text")).toContainText("a quarter inch more inside than out");
  // Asked again with nothing changed: the editor sends the stamp it holds.
  await expect.poll(() => onBackend(app, (b) => b.calls("get_inclusions").some((call) => call.held.length === 1)), { timeout: 6000 }).toBe(true);
  // Zampanò changes in another tab (and gets a Comment there): the poll brings both.
  await onBackend(app, (b) => {
    b.vault.texts["Zampanò"] = b.vault.texts["Zampanò"].replace("more inside than out", "more inside than out, again");
    b.vault.includedComments["Zampanò"] = [{ id: "z1", from: 23, to: 30, sender: "author", body: "Which house?", quote: "It meas", replies: [] }];
  });
  await expect(block.locator(".cm-inclusion-text")).toContainText("more inside than out, again", { timeout: 6000 });
  await expect(block.locator(".cm-comment")).toHaveText("It meas");
  await app.locator("#panel-toggle").click();
  await app.locator("#panel-tab-comments").click();
  await expect(app.locator(".comment-card", { hasText: "Which house?" })).toBeVisible();
});

/** Rain as a Collection: Zampanò's "The Navidson Record" after "She walked home.", and all of Zampanò after "Morning came slowly.". */
async function rainIncludingTwice(page: Page) {
  await seed(page, (vault) => {
    vault.texts.Rain = vault.texts.Rain.replace("She walked home.", "She walked home.\n￼").replace("Morning came slowly.", "Morning came slowly.\n￼");
    vault.included.Rain = [{ work: "Zampanò", chapter: 52 }, { work: "Zampanò", chapter: null }];
  });
  await page.goto("/");
  await expect(page.locator(".cm-inclusion")).toHaveCount(2);
}

/** Notes the Inclusion blocks drawn now, to tell later whether they're the very same ones. */
const noteBlocks = (page: Page) => page.evaluate(() => {
  (window as unknown as { blocks: Element[] }).blocks = [...document.querySelectorAll(".cm-inclusion-block")];
});
/** For each Inclusion block noted: is it still drawn, and the line it follows. */
const notedBlocks = (page: Page) => page.evaluate(() => (window as unknown as { blocks: Element[] }).blocks.map((b) => [b.isConnected, b.previousElementSibling?.textContent]));

test("typing in a Collection moves its included texts along without drawing them again", async ({ page }) => {
  await rainIncludingTwice(page);
  await noteBlocks(page);
  // Before, between and after the Inclusions.
  await endOf(page, "The rain had stopped.");
  await page.keyboard.type(" Still.");
  await endOf(page, "Morning came slowly.");
  await page.keyboard.type(" So slowly.");
  await endOf(page, "The end.");
  await page.keyboard.type(" Really.");
  await expect.poll(() => onBackend(page, (b) => b.vault.texts.Rain)).toContain("The end. Really.");
  expect(await onBackend(page, (b) => b.vault.texts.Rain)).toContain("She walked home.\n￼\n\n= Two\n\nMorning came slowly. So slowly.\n￼\n");
  expect(await notedBlocks(page)).toEqual([[true, "She walked home."], [true, "Morning came slowly. So slowly."]]);
  // Asked for again since (nothing changed): still the same.
  const asked = await onBackend(page, (b) => b.calls("get_inclusions").length);
  await expect.poll(() => onBackend(page, (b) => b.calls("get_inclusions").length), { timeout: 6000 }).toBeGreaterThan(asked);
  expect(await notedBlocks(page)).toEqual([[true, "She walked home."], [true, "Morning came slowly. So slowly."]]);
  // Folding still folds the one clicked, where it is now.
  await page.locator(".cm-inclusion").nth(1).locator(".cm-inclusion-fold").click();
  await expect(page.locator(".cm-inclusion").nth(1).locator(".cm-inclusion-text")).toHaveCount(0);
  await expect(page.locator(".cm-inclusion").nth(0).locator(".cm-inclusion-text")).toHaveCount(1);
});

test("a Footnote typed before an Inclusion numbers the notes printed in it on after it", async ({ page }) => {
  await seed(page, (vault) => {
    vault.texts["Zampanò"] = vault.texts["Zampanò"].replace("a quarter inch", "a quarter inch#footnote[Exactly.]");
  });
  await rainIncludingTwice(page);
  const numbers = () => page.locator(".cm-inclusion .cm-incl-note").evaluateAll((notes) => notes.map((n) => (n as HTMLElement).dataset.n));
  await expect.poll(numbers).toEqual(["1", "2"]);
  await endOf(page, "The rain had stopped.");
  await page.keyboard.press("Control+Alt+f");
  await page.keyboard.type("Wet.");
  await expect.poll(numbers).toEqual(["2", "3"]);
  // One typed between them: only the later one's.
  await endOf(page, "Morning came slowly.");
  await page.keyboard.press("Control+Alt+f");
  await page.keyboard.type("Slow.");
  await expect.poll(numbers).toEqual(["2", "4"]);
});

test("an Inclusion whose character is deleted goes, and the others stay as they were", async ({ page }) => {
  await rainIncludingTwice(page);
  await noteBlocks(page);
  // Its line joined to the one before: shown in that line now.
  await endOf(page, "She walked home.");
  await page.keyboard.press("Delete");
  await expect(page.locator(".cm-line .cm-inclusion")).toHaveCount(1);
  await page.keyboard.press("Delete");
  await expect(page.locator(".cm-inclusion")).toHaveCount(1);
  await expect.poll(() => onBackend(page, (b) => b.vault.texts.Rain)).toContain("She walked home.\n\n= Two");
  expect((await notedBlocks(page))[1]).toEqual([true, "Morning came slowly."]);
});

test("Find highlights its matches in included text, as the text around it is typed in", async ({ page }) => {
  await rainIncludingTwice(page);
  await line(page, "She walked home.").click();
  await page.keyboard.press("Control+f");
  await page.keyboard.type("quarter inch");
  const found = page.locator(".cm-inclusion .cm-find-match");
  await expect(found).toHaveText(["quarter inch", "quarter inch"]);
  await expect(page.locator(".cm-inclusion .cm-find-current")).toHaveCount(1);
  await endOf(page, "The rain had stopped.");
  await page.keyboard.type(" Still.");
  await expect(found).toHaveText(["quarter inch", "quarter inch"]);
  await page.locator("#find-input").focus();
  await page.keyboard.press("Escape");
  await expect(found).toHaveCount(0);
});

test("a whole included Work shows its own Chapters a level down in the Chapter list", async ({ app }) => {
  await endOf(app, "The end.");
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Include in Rain…" }).click();
  await app.locator("#menu button", { hasText: "The whole Work" }).click();
  const entry = app.locator("#chapters-list li.included");
  await expect(entry.locator(".chapter-sub li .chapter-title")).toHaveText(["Exploration A", "The Navidson Record"]);
  await expect(entry.locator("> .chapter-title")).toHaveText("Zampanò");
  await expect(entry.locator("> .chapter-words")).toHaveText("15"); // its Chapters' 6 and 9: headings aren't counted
  await app.screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/whole.png` : undefined });
});

test("a Chapter split in its own Work shows a note, and the new one can be included too", async ({ app }) => {
  // In Zampanò, "Exploration A" now has a new Chapter after it ("Interlude", at 52).
  await onBackend(app, (b) => {
    b.vault.splits = { "Zampanò": { after: 0, title: "Interlude", at: 52 } };
  });
  await endOf(app, "She walked home.");
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Include in Rain…" }).click();
  await app.locator("#menu button", { hasText: "Chapter: Exploration A" }).click();
  const note = app.locator(".cm-inclusion-split");
  await expect(note).toContainText("Zampanò has a new Chapter after this one, not included: “Interlude”.");
  await app.screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/split.png` : undefined });
  await note.locator("button", { hasText: "Include it here too" }).click();
  // A second Inclusion, of the new Chapter, right after the first; and the note goes.
  await expect.poll(async () => (await ops(app)).filter((op) => op.op === "include").map((op: any) => op.chapter)).toEqual([0, 52]);
  expect(await textOf(app)).toContain("She walked home.\n\uFFFC\n\uFFFC\n");
  await expect(note).toHaveCount(0);
  expect(await onBackend(app, (b) => b.calls("settle_split").length > 0)).toBe(true);
});

test("an Inclusion gets Styles of its own from the bar", async ({ app }) => {
  await endOf(app, "She walked home.");
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Include in Rain…" }).click();
  await app.locator("#menu button", { hasText: "The whole Work" }).click();
  const styles = app.locator(".cm-inclusion .cm-inclusion-styles");
  await expect(styles).toHaveText("Styles");
  await styles.click();
  await app.locator("#menu button", { hasText: "Courier voice" }).click();
  await expect.poll(() => onBackend(app, (b) => b.calls("set_inclusion_styles")[0]?.styles)).toEqual(["Courier voice"]);
  await expect(styles).toHaveText("Styles (1)");
  // Picked again: taken off.
  await styles.click();
  await expect(app.locator("#menu button", { hasText: "✓ Courier voice" })).toBeVisible();
  await app.locator("#menu button", { hasText: "No Styles of its own" }).click();
  await expect(styles).toHaveText("Styles");
});

test("the PDF of a Milestone shown in the Page preview is of that Milestone", async ({ app }) => {
  await app.getByRole("button", { name: "Show the panel" }).click();
  await app.locator("#panel-tab-pages").click();
  // Name a Milestone, as the Author would.
  await app.locator("#works li.work-entry", { hasText: "Rain" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Name a Milestone…" }).click();
  await app.locator("#ask-text-input").fill("Sent");
  await app.locator("#ask-text-ok").click();
  const version = app.locator("#preview-version");
  await expect(version).toBeVisible();
  await version.selectOption("00000001:90");
  await app.locator("#preview-pdf").click();
  await expect.poll(() => onBackend(app, (b) => b.calls("export_pdf")[0]?.milestone)).toBe("00000001:90");
  // Back to now: an Export of now.
  await version.selectOption({ index: 0 });
  await app.locator("#preview-pdf").click();
  await expect.poll(() => onBackend(app, (b) => b.calls("export_pdf").map((call) => call.milestone))).toEqual(["00000001:90", null]);
});

test("closing a Work in the background whose Milestone was shown asks Rust to forget that Work once", async ({ page }) => {
  await seed(page, (vault) => {
    vault.layout = { tabs: ["Rain", "Zampanò"], active: "Rain", cursors: {}, reading: null };
    vault.milestones.Rain = [{ id: "00000001:90", name: "Sent", timeMs: 0 }];
    vault.milestones["Zampanò"] = [{ id: "00000001:91", name: "First draft", timeMs: 0 }, { id: "00000001:92", name: "Second", timeMs: 0 }];
  });
  await page.goto("/");
  await expect(line(page, "She walked home.")).toBeVisible();
  await page.getByRole("button", { name: "Show the panel" }).click();
  await page.locator("#panel-tab-pages").click();
  const version = page.locator("#preview-version");
  await version.selectOption("00000001:90");
  await expect.poll(() => onBackend(page, (b) => b.calls("compile_preview").some((call) => call.milestone === "00000001:90"))).toBe(true);
  // Another Work in front, with Milestones of its own in the picker.
  const tab = (name: string) => page.locator("#tabbar .tab", { hasText: name });
  await tab("Zampanò").locator(".tab-name").click();
  await expect(version.locator("option", { hasText: "First draft" })).toHaveCount(1);
  await tab("Rain").locator(".tab-close").click();
  await expect(tab("Rain")).toHaveCount(0);
  await expect.poll(() => onBackend(page, (b) => b.calls("forget_preview").length)).toBeGreaterThan(0);
  // Rust forgets Rain's Milestones with it: nothing is sent for them, nor for Zampanò's.
  expect(await onBackend(page, (b) => b.calls("forget_preview"))).toEqual([{ id: "Rain" }]);
});

test("a Work dragged from the Vault into the text is included where it's dropped", async ({ app }) => {
  const zampano = app.locator("#works li.work-entry", { hasText: "Zampanò" }).locator(".entry");
  await zampano.dragTo(line(app, "She walked home."));
  // Dropped on a line with text: on a line of its own after it.
  await expect.poll(async () => (await ops(app)).find((op) => op.op === "include")).toMatchObject({ work: "Zampanò", chapter: null });
  expect(await textOf(app)).toContain("She walked home.\n\uFFFC\n");
  await expect(app.locator(".cm-inclusion .cm-inclusion-label")).toHaveText("Zampanò");
  // A Work dragged into itself is refused, and nothing changes.
  await app.locator("#works li.work-entry", { hasText: "Rain" }).locator(".entry").dragTo(line(app, "The end."));
  await expect(app.locator("#error")).toContainText("can't include itself");
  expect((await ops(app)).filter((op) => op.op === "include")).toHaveLength(1);
  expect((await textOf(app)).match(/\uFFFC/g)).toHaveLength(1);
});

test("Works picked in the Vault become a new Collection, in the order they were picked", async ({ app }) => {
  const entry = (name: string) => app.locator("#works li.work-entry", { hasText: name });
  await entry("Zampanò").locator(".entry-name").click({ modifiers: ["ControlOrMeta"] });
  await entry("Rain").locator(".entry-name").click({ modifiers: ["ControlOrMeta"] });
  // Each is marked with its place in the Collection (Rain is listed first, picked second).
  await expect(app.locator("#works li.picked .entry-pick")).toHaveText(["2", "1"]);
  expect(await onBackend(app, (b) => b.calls("open_work").length)).toBe(1); // only Rain, at the start
  await entry("Rain").click({ button: "right" });
  await app.locator("#menu button", { hasText: "New Collection from selected Works (2)…" }).click();
  await expect(app.locator("#ask-text")).toContainText("It includes Zampanò, Rain, in that order.");
  await app.locator("#ask-text-input").fill("Both");
  await app.locator("#ask-text-ok").click();
  await expect.poll(() => onBackend(app, (b) => b.calls("create_collection")[0]))
    .toEqual({ id: "Both", works: ["Zampanò", "Rain"] });
  // It opens, showing both, and the selection is cleared.
  await expect(app.locator(".pane:not([hidden]) .cm-inclusion-label")).toHaveText(["Zampanò", "Rain"]);
  await expect(app.locator("#works li.picked")).toHaveCount(0);
  await app.screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/collection.png` : undefined });
});

test("in the Raw view an Inclusion is one line saying what it includes", async ({ app }) => {
  await endOf(app, "She walked home.");
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Include in Rain…" }).click();
  await app.locator("#menu button", { hasText: "Chapter: The Navidson Record" }).click();
  await expect(app.locator(".cm-inclusion")).toBeVisible();
  await fromTabMenu(app, "Raw view");
  const raw = app.locator(".cm-inclusion-raw");
  await expect(raw).toHaveText('#inclusion("Zampanò", chapter: "The Navidson Record")');
  await expect(app.locator(".cm-inclusion")).toHaveCount(0);
  await app.screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/raw.png` : undefined });
  // Typing after it goes after it; the line itself can't be typed in.
  await line(app, "She walked home.").click();
  await app.keyboard.press("ArrowDown");
  await app.keyboard.press("End");
  await app.keyboard.type(" After.");
  await expect.poll(() => textOf(app)).toContain("\uFFFC After.");
  // Back in the Formatted view: the block again.
  await fromTabMenu(app, "Formatted view");
  await expect(app.locator(".cm-inclusion .cm-inclusion-label")).toHaveText("Zampanò: The Navidson Record");
});

test("with the Colours Vault Mod, a Work is coloured from its right-click menu", async ({ app }) => {
  const rain = app.locator("#works li.work-entry", { hasText: "Rain" });
  // Without the Mod, there's no Colour… to choose.
  await rain.locator(".entry-name").click({ button: "right" });
  await expect(app.locator("#menu button", { hasText: "Mods…" })).toBeVisible();
  await expect(app.locator("#menu button", { hasText: "Colour…" })).toHaveCount(0);
  await app.keyboard.press("Escape");
  // Switched on in Settings, for the whole Vault.
  await app.locator("#open-settings").click();
  await app.locator("#settings-tab-vault").click();
  await app.locator("#vault-mods label", { hasText: "Colours" }).locator("input").check();
  await expect.poll(() => onBackend(app, (b) => b.vault.vaultMods)).toEqual(["colours"]);
  await app.locator("#settings button[value=done]").click();
  await rain.locator(".entry-name").click({ button: "right" });
  await app.locator("#menu button", { hasText: "Colour…" }).click();
  await app.locator("#menu .colour-pick[aria-label=Red]").click();
  await expect.poll(() => onBackend(app, (b) => b.vault.colours.works.Rain)).toBe("red");
  await expect(rain).toHaveClass(/coloured/);
  const red = await app.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--reviewer-red").trim());
  const shown = await rain.locator(".entry-name").evaluate((el) => getComputedStyle(el).color);
  const probe = await app.evaluate((c) => {
    const el = document.createElement("span");
    el.style.color = c;
    document.body.append(el);
    const rgb = getComputedStyle(el).color;
    el.remove();
    return rgb;
  }, red);
  expect(shown).toBe(probe);
  // No colour again.
  await rain.locator(".entry-name").click({ button: "right" });
  await app.locator("#menu button", { hasText: "Colour…" }).click();
  await app.locator("#menu .colour-pick[aria-label='No colour']").click();
  await expect(rain).not.toHaveClass(/coloured/);
});

test("Works and folders move by dragging onto a folder, or with Move to…", async ({ page }) => {
  await seed(page, (vault) => {
    vault.texts["Short stories/Storm"] = "= Storm\n\nThunder.\n";
    vault.vaultFolders = ["Notes"];
  });
  await page.goto("/");
  await expect(line(page, "She walked home.")).toBeVisible();
  const renames = () => onBackend(page, (b) => b.log.filter((e) => e.cmd.startsWith("rename_")).map((e) => [e.cmd, e.args]));
  const folderRow = (name: string) => page.locator("#works li.folder > .folder-toggle", { hasText: name }).first();

  // Rain (open in its tab) dragged onto a closed folder: it moves in, the folder opens and the
  // row flashes; the tab follows it.
  await page.locator("#works li.work-entry", { hasText: "Rain" }).locator(".entry").dragTo(folderRow("Short stories"));
  await expect.poll(renames).toEqual([["rename_work", { id: "Rain", name: "Short stories/Rain" }]]);
  const moved = page.locator('#works li.work-entry[data-id="Short stories/Rain"]');
  await expect(moved).toBeVisible();
  await expect(moved).toHaveClass(/just-moved/);
  await expect(line(page, "She walked home.")).toBeVisible();

  // A folder dragged onto another goes in.
  await folderRow("Notes").dragTo(folderRow("Short stories"));
  await expect.poll(async () => (await renames()).at(-1)).toEqual(["rename_folder", { path: "Notes", name: "Short stories/Notes" }]);
  await expect(page.locator('#works li.folder[data-path="Short stories/Notes"]')).toBeVisible();
  // But not into one inside itself: nothing moves, and the info line says why.
  await folderRow("Short stories").dragTo(folderRow("Notes"));
  await expect(page.locator("#info")).toHaveText("A folder can't go inside itself.");
  expect(await renames()).toHaveLength(2);

  // Move to…: from the right-click menu, to the top of the Vault.
  await page.locator("#works li.work-entry", { hasText: "Storm" }).locator(".entry-name").click({ button: "right" });
  await page.locator("#menu button", { hasText: "Move to…" }).click();
  await expect(page.locator("#menu button")).toHaveText(["Top of the Vault", "Short stories/Notes"]);
  await page.locator("#menu button", { hasText: "Top of the Vault" }).click();
  await expect.poll(async () => (await renames()).at(-1)).toEqual(["rename_work", { id: "Short stories/Storm", name: "Storm" }]);
  await expect(page.locator('#works > li.work-entry[data-id="Storm"]')).toBeVisible();

});

test("the Style library and the trash are pinned under the Works, above the Chapters", async ({ app }) => {
  const order = await app.evaluate(() => [...document.querySelectorAll("#sidebar > *")].map((el) => el.id));
  expect(order).toEqual(["sidebar-top", "sidebar-vault", "sidebar-shelf", "chapters"]);
  await expect(app.locator("#sidebar-shelf #library")).toBeVisible();
  // However the Works scroll, the shelf stays where it is.
  const before = await app.locator("#sidebar-shelf").boundingBox();
  await app.locator("#sidebar-vault").evaluate((el) => (el.scrollTop = 1000));
  expect(await app.locator("#sidebar-shelf").boundingBox()).toEqual(before);
});

test("each Style library group has a plus box on its line for making a new one", async ({ app }, info) => {
  await app.locator("#library > summary").click();
  const styles = app.locator("#library .library-group", { has: app.locator("summary", { hasText: "Styles" }) });
  const plus = styles.locator("summary .library-add");
  await expect(app.locator("#library .library-add")).toHaveCount(3);
  // At the right end of the group's line.
  const line = (await styles.locator("summary").boundingBox())!;
  const box = (await plus.boundingBox())!;
  expect(line.x + line.width - (box.x + box.width)).toBeLessThan(8);
  await app.locator("#library").screenshot({ path: info.outputPath("library.png") });
  // It asks for the new one's name, and the group stays as it was.
  const open = await styles.evaluate((d) => (d as HTMLDetailsElement).open);
  await plus.click();
  await expect(app.locator("#ask-text")).toBeVisible();
  await expect(app.locator("#ask-text-question")).toHaveText("What's the new Style called?");
  expect(await styles.evaluate((d) => (d as HTMLDetailsElement).open)).toBe(open);
  await app.keyboard.press("Escape");
});

test("a Work's Preamble… and Mods… are in the tab row's menu and the Work's, not on the Work when hovered", async ({ app }, info) => {
  const rain = app.locator("#works li.work-entry", { hasText: "Rain" });
  await rain.hover();
  await expect(rain.locator("button", { hasText: /Preamble…|Mods…/ })).toHaveCount(0);
  // In the tab row's ⌄ menu, beside Find, a Comment on the Work and the Raw view, for the Work in front.
  await app.locator("#tab-menu").click();
  await expect(app.locator("#menu button")).toHaveText(["Find and replace", "Comment on this Work…", "Raw view", "Preamble…", "Mods…"]);
  await app.keyboard.press("Escape");
  await expect(app.locator("#menu")).toHaveCount(0);
  // And the panel's symbol at the far right, as ☰ is at the far left.
  expect(await app.evaluate(() => document.querySelector("#tabrow")!.lastElementChild!.id)).toBe("panel-toggle");
  await app.locator("#tabrow").screenshot({ path: info.outputPath("tabrow.png") });
  // The panel's button is a symbol, saying what it does and whether the panel shows.
  const toggle = app.locator("#panel-toggle");
  await expect(toggle).toHaveText("");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toHaveAttribute("aria-label", "Show the panel");
  await toggle.click();
  await expect(app.locator("#side-panel")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toHaveAttribute("aria-label", "Hide the panel");
  await expect(toggle).toHaveAttribute("title", /^Hide the panel \(/);
  await app.locator("#tabrow").screenshot({ path: info.outputPath("tabrow-shown.png") });
  await toggle.click();
  await expect(app.locator("#side-panel")).toBeHidden();
  await fromTabMenu(app, "Preamble…");
  await expect(app.locator("#preamble")).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(app.locator("#preamble")).toBeHidden();
  await fromTabMenu(app, "Mods…");
  await expect(app.locator("#mods")).toBeVisible();
  await app.locator("#mods button[value=done]").click();
  // And in the Work's right-click menu.
  await rain.locator(".entry-name").click({ button: "right" });
  await expect(app.locator("#menu button", { hasText: "Preamble…" })).toBeVisible();
  await expect(app.locator("#menu button", { hasText: "Mods…" })).toBeVisible();
});

test("a click outside a dialog closes it as Esc does, unless it started inside or the dialog says no", async ({ app }) => {
  await app.locator("#library > summary").click();
  const dialog = app.locator("#ask-text");
  const plus = app.locator("#library .library-add").first();
  await plus.click();
  await expect(dialog).toBeVisible();
  // Selecting the name and letting go outside: still open.
  const field = (await app.locator("#ask-text-input").boundingBox())!;
  await app.mouse.move(field.x + 5, field.y + field.height / 2);
  await app.mouse.down();
  await app.mouse.move(5, 5);
  await app.mouse.up();
  await expect(dialog).toBeVisible();
  // A click on the backdrop: closed, and nothing made.
  await app.mouse.click(5, 5);
  await expect(dialog).toBeHidden();
  expect(await onBackend(app, (b) => b.calls("create_library"))).toEqual([]);
  // A dialog that's busy (as an update installing) refuses Esc, and the click outside too.
  await app.evaluate(() => document.getElementById("ask-text")!.addEventListener("cancel", (e) => e.preventDefault()));
  await plus.click();
  await app.mouse.click(5, 5);
  await expect(dialog).toBeVisible();
});

test("the tab row's menu opens the Find bar, and its × closes it again", async ({ app }) => {
  await fromTabMenu(app, "Find and replace");
  await expect(app.locator("#find-bar")).toBeVisible();
  await expect(app.locator("#find-input")).toBeFocused();
  await app.locator("#find-close").click();
  await expect(app.locator("#find-bar")).toBeHidden();
  await fromTabMenu(app, "Find and replace");
  await expect(app.locator("#find-bar")).toBeVisible();
});

// ---- The Reading panel (reading.ts) ----

const reading = (page: Page) => page.locator("#reading-panel");
const readLine = (page: Page, text: string): Locator => reading(page).locator(".cm-line", { hasText: text }).first();
const savedReading = (page: Page) =>
  onBackend(page, (b) => b.calls("save_layout").map((call) => call.layout.reading).pop());

test("another Work is read beside the one being written: read-only, found in, and closed", async ({ app }) => {
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Read beside" }).click();
  await expect(reading(app).locator("#reading-name")).toHaveText("Zampanò");
  await expect(readLine(app, "The hallway was not there before.")).toBeVisible();
  // The Work in front is still the one being written.
  await expect(app.locator("#tabbar .tab.active")).toHaveText(/Rain/);
  await expect(app.locator("#tabbar .tab")).toHaveCount(1);
  // Nothing can be typed in it.
  await readLine(app, "The hallway was not there before.").click();
  await app.keyboard.type("Nope");
  await expect(readLine(app, "The hallway was not there before.")).toHaveText("The hallway was not there before.");
  expect(await onBackend(app, (b) => b.vault.texts["Zampanò"])).not.toContain("Nope");
  // Its Chapters, to go to.
  await expect(app.locator("#reading-chapters option")).toHaveText(["Go to Chapter…", "Exploration A", "The Navidson Record"]);
  // Find finds in it, at its top, and never replaces there.
  await app.keyboard.press("Control+f");
  await expect(reading(app).locator("#find-bar")).toBeVisible();
  await expect(app.locator("#find-toggle-replace")).toBeHidden();
  await app.keyboard.type("quarter inch");
  await expect(app.locator("#find-count")).toHaveText("1 of 1");
  await app.keyboard.press("Control+h");
  await expect(app.locator("#find-replace-row")).toBeHidden();
  await app.keyboard.press("Escape");
  await expect(app.locator("#find-bar")).toBeHidden();
  // Remembered on this Device, then closed.
  await expect.poll(() => savedReading(app)).toMatchObject({ work: "Zampanò" });
  await app.locator("#reading-close").click();
  await expect(reading(app)).toBeHidden();
  await expect.poll(() => savedReading(app)).toBeNull();
  // Find is back above the editor, for the Work in front.
  await line(app, "She walked home.").click();
  await app.keyboard.press("Control+f");
  await expect(app.locator("main #find-bar")).toBeVisible();
  await expect(app.locator("#find-toggle-replace")).toBeVisible();
});

test("the Work in front, read beside itself, follows the typing at once", async ({ app }) => {
  await app.locator("#tabbar .tab", { hasText: "Rain" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Read beside" }).click();
  await expect(readLine(app, "Morning came slowly.")).toBeVisible();
  await endOf(app, "The end.");
  await app.keyboard.type(" Really, the end.");
  await expect(readLine(app, "The end. Really, the end.")).toBeVisible();
});

test("a Comment in the Work being read shows as a card, and opens in its Comments panel", async ({ app }) => {
  await onBackend(app, (b) => {
    const text = b.vault.texts["Zampanò"];
    const from = text.indexOf("hallway");
    b.vault.readingMarks = { "Zampanò": [{
      id: "c1", ranges: [[from, from + 7]], onWork: false, onAnnotation: null, annotationGone: false, sender: "reviewer/anna", name: "Anna", colour: "teal",
      body: "Which hallway?", resolved: false, quote: "hallway", timeMs: 0, otherBody: null,
      replies: [{ id: "r1", sender: "author", name: "Author", colour: "author", body: "The one on Ash Tree Lane.", timeMs: 0, otherBody: null }],
    }] };
  });
  await app.locator("#works li.work-entry", { hasText: "Zampanò" }).click({ button: "right" });
  await app.locator("#menu button", { hasText: "Read beside" }).click();
  const highlight = reading(app).locator(".cm-comment", { hasText: "hallway" });
  await expect(highlight).toBeVisible();
  await highlight.click();
  const card = app.locator("#reading-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("Which hallway?");
  await expect(card).toContainText("The one on Ash Tree Lane.");
  await card.locator("button", { hasText: "Open in the Comments panel" }).click();
  await expect(app.locator("#tabbar .tab.active")).toHaveText(/Zampanò/);
  await expect(app.locator("#comments-pane")).toBeVisible();
  // It's open in a tab now: the panel shows the tab's text from here on.
  await expect(readLine(app, "The hallway was not there before.")).toBeVisible();
});

test("the Work being read is back after a restart, and a Work dragged onto the panel is read there", async ({ page }) => {
  await seed(page, (vault) => {
    vault.layout.reading = { work: "Rain", identity: null, top: 0 };
  });
  await page.goto("/");
  await expect(readLine(page, "Morning came slowly.")).toBeVisible();
  await page.locator("#works li.work-entry", { hasText: "Zampanò" }).locator(".entry").dragTo(readLine(page, "Morning came slowly."));
  await expect(page.locator("#reading-name")).toHaveText("Zampanò");
  await expect(readLine(page, "The hallway was not there before.")).toBeVisible();
});

test("the Dialogue checker marks dialogue, and a Suggestion is accepted as typing, or the Mark dismissed", async ({ app }) => {
  // Switched on in the Work's Mods.
  const rain = app.locator("#works li.work-entry", { hasText: "Rain" });
  await rain.locator(".entry-name").click({ button: "right" });
  await app.locator("#menu button", { hasText: "Mods…" }).click();
  await app.locator("#mods-list label", { hasText: "Dialogue checker" }).locator("input").check();
  await expect.poll(() => onBackend(app, (b) => b.vault.mods.Rain)).toContain("dialogue");
  await app.locator("#mods button[value=done]").click();

  await endOf(app, "She walked home.");
  await app.keyboard.type(' "Hi." she said. "Wait---" She shouted.');
  const mark = app.locator(".cm-mark-rule");
  await expect(mark).toHaveCount(2, { timeout: 5000 });
  await expect(app.locator("#mark-counts .mark-count-rule")).toHaveText("2");

  // Ctrl+. on the first: its card, and 1 accepts the Suggestion, as an edit typed by the Author.
  await mark.first().click();
  await app.keyboard.press("Escape");
  await app.keyboard.press("Control+.");
  const card = app.locator(".cm-mark-card");
  await expect(card).toContainText("Rule break");
  await expect(card.locator(".cm-mark-suggestion").first()).toContainText('"Hi," she said.');
  await app.keyboard.press("1");
  await expect.poll(() => textOf(app)).toContain('She walked home. "Hi," she said.');
  expect((await ops(app)).some((op) => op.op === "type" && op.text === ",")).toBe(true);

  // F8 goes to the other, and D dismisses it: kept by the Vault, not typed.
  await app.keyboard.press("F8");
  await expect(card).toContainText("lowercase");
  await app.keyboard.press("d");
  await expect(app.locator(".cm-mark")).toHaveCount(0);
  expect((await ops(app)).some((op) => op.op === "dismiss" && (op as any).key === "dialogue/capital-tag")).toBe(true);
  await expect(app.locator("#mark-counts")).toBeHidden();
  // Still dismissed after the Mods look again.
  await app.keyboard.press("End");
  await app.keyboard.type(" Fine.");
  await app.waitForTimeout(1200);
  await expect(app.locator(".cm-mark")).toHaveCount(0);
});

test("Prose stats list the words used most and their Echoes, worked out in a worker, and a word is hidden", async ({ app }) => {
  const workerTrouble: string[] = [];
  app.on("console", (m) => {
    if (m.type() === "error" && m.text().includes("Prose stats")) workerTrouble.push(m.text());
  });
  // No tab until the Work has the Mod.
  await app.locator("#panel-toggle").click();
  await expect(app.locator("#panel-tab-comments")).toBeVisible();
  await expect(app.locator("#panel-tab-prose")).toBeHidden();
  const rain = app.locator("#works li.work-entry", { hasText: "Rain" });
  await rain.locator(".entry-name").click({ button: "right" });
  await app.locator("#menu button", { hasText: "Mods…" }).click();
  await app.locator("#mods-list label", { hasText: "Prose stats" }).locator("input").check();
  await expect.poll(() => onBackend(app, (b) => b.vault.mods.Rain)).toContain("prose");
  await app.locator("#mods button[value=done]").click();
  await expect(app.locator("#panel-tab-prose")).toBeVisible();

  await endOf(app, "She walked home.");
  await app.keyboard.type(" She walked on. Then she walked back.");
  await app.locator("#panel-tab-prose").click();
  const pane = app.locator("#prose-pane");
  // The in-memory families take -ed off; "she" and "the" are common words, left out.
  const walk = pane.locator(".prose-row", { hasText: "walk" });
  await expect(walk.locator(".prose-num")).toHaveText("3", { timeout: 5000 });
  await expect(pane.locator(".prose-row .prose-label", { hasText: /^she$/ })).toHaveCount(0);
  await expect(pane.locator(".prose-echo", { hasText: "walked" }).first()).toBeVisible();

  // Picked: every place highlighted in the text, the first more strongly, and › goes on.
  await walk.click();
  await expect(pane.locator(".prose-where")).toHaveText("1 of 3");
  await expect(app.locator(".cm-prose-hit")).toHaveCount(3);
  await expect(app.locator(".cm-prose-current")).toHaveCount(1);
  await pane.locator(".prose-step", { hasText: "›" }).click();
  await expect(pane.locator(".prose-where")).toHaveText("2 of 3");

  // Hidden in this Work: kept in its Mod settings, gone from the list, and shown under it.
  await pane.locator(".prose-hide").click();
  await expect.poll(() => onBackend(app, (b) => b.vault.modSettings.work.Rain?.["prose.hide.walk"])).toBe("on");
  await expect(pane.locator(".prose-row", { hasText: "walk" })).toHaveCount(0);
  await expect(pane.locator(".prose-hidden")).toContainText("walk");
  expect(workerTrouble, "the worker started and kept working").toEqual([]);
});

test("a click on a Mark that's also hovered long enough shows one card, not two (issue #3)", async ({ app }) => {
  const rain = app.locator("#works li.work-entry", { hasText: "Rain" });
  await rain.locator(".entry-name").click({ button: "right" });
  await app.locator("#menu button", { hasText: "Mods…" }).click();
  await app.locator("#mods-list label", { hasText: "Dialogue checker" }).locator("input").check();
  await expect.poll(() => onBackend(app, (b) => b.vault.mods.Rain)).toContain("dialogue");
  await app.locator("#mods button[value=done]").click();
  await endOf(app, "She walked home.");
  await app.keyboard.type(' "Hi." she said.');
  const mark = app.locator(".cm-mark-rule");
  await expect(mark).toHaveCount(1, { timeout: 5000 });

  // The hover's wait (400 ms) runs out between mousedown and the click: it shows its card first.
  const box = (await mark.boundingBox())!;
  await app.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await app.mouse.down();
  await app.waitForTimeout(700);
  await app.mouse.up();
  await app.waitForTimeout(300);
  await expect(app.locator(".cm-mark-card")).toHaveCount(1);
});

test("the Spellchecker marks unknown words, suggests when asked, and allows a name in the Work", async ({ app }) => {
  const rain = app.locator("#works li.work-entry", { hasText: "Rain" });
  await rain.locator(".entry-name").click({ button: "right" });
  await app.locator("#menu button", { hasText: "Mods…" }).click();
  await app.locator("#mods-list label", { hasText: "Spellchecker" }).locator("input").check();
  await expect.poll(() => onBackend(app, (b) => b.vault.mods.Rain)).toContain("spellcheck");
  await expect(app.locator("#mods-list")).toContainText("English (United Kingdom)");
  await app.locator("#mods button[value=done]").click();
  // The platform's own spellchecking stays off.
  await expect(app.locator(".cm-content").first()).toHaveAttribute("spellcheck", "false");

  await endOf(app, "She walked home.");
  await app.keyboard.type(" Teh rain fell on Kvothe.");
  await expect(app.locator(".cm-mark-mistake")).toHaveCount(1, { timeout: 5000 });
  await expect(app.locator(".cm-mark-query")).toHaveCount(1);

  // Ctrl+. on "Teh": its Suggestions come when the card opens, capitalised as typed; 1 accepts.
  await app.locator(".cm-mark-mistake").click();
  await app.keyboard.press("Escape");
  await app.keyboard.press("Control+.");
  const card = app.locator(".cm-mark-card");
  await expect(card).toContainText("Mistake");
  await expect(card.locator(".cm-mark-suggestion").first()).toHaveText(/The/);
  await expect(card).toContainText("Dismiss here only");
  await app.keyboard.press("1");
  await expect.poll(() => textOf(app)).toContain("She walked home. The rain fell on Kvothe.");

  // "Kvothe" looks like a name: Allow in Work keeps it for this Work, and its Mark goes.
  await app.locator(".cm-mark-query").click();
  await card.locator("button", { hasText: "Allow in Work" }).click();
  await expect.poll(() => onBackend(app, (b) => b.vault.modSettings.work.Rain)).toEqual({ "spellcheck.allow.Kvothe": "on" });
  await expect(app.locator(".cm-mark")).toHaveCount(0, { timeout: 5000 });
});

test("the Spellchecker says what it can get wrong, and shows five Suggestions with the rest under See more", async ({ app }) => {
  const rain = app.locator("#works li.work-entry", { hasText: "Rain" });
  await rain.locator(".entry-name").click({ button: "right" });
  await app.locator("#menu button", { hasText: "Mods…" }).click();
  const row = app.locator("#mods-list li.mod-row", { hasText: "Spellchecker" });
  // In its About, which pops up, not in the list itself.
  await expect(row.locator(".mod-caveat")).toHaveCount(0);
  // The Dialogue checker's first: an About's note covers the rows under its button, so the
  // Spellchecker's, a row up, can still be clicked while it shows.
  await app.locator("#mods-list li.mod-row", { hasText: "Dialogue checker" }).locator(".mod-about").click();
  await expect(app.locator("#menu.menu-note .mod-caveat")).toContainText("isn't perfect");
  await row.locator(".mod-about").click();
  await expect(app.locator("#menu.menu-note .mod-caveat")).toContainText("only been tested on English");
  await app.keyboard.press("Escape");
  await expect(app.locator("#menu")).toHaveCount(0);
  await expect(app.locator("#mods")).toBeVisible(); // Escape closed only the About
  await expect(app.locator("#mods-list li.mod-row", { hasText: "Grammar checker" }).locator(".mod-beta")).toHaveText("(beta)");
  await row.locator("label", { hasText: "Spellchecker" }).locator("input").check();
  await expect.poll(() => onBackend(app, (b) => b.vault.mods.Rain)).toContain("spellcheck");
  await app.locator("#mods button[value=done]").click();

  // From the keyboard: five, then M shows the other two, and 7 accepts the last.
  await endOf(app, "She walked home.");
  await app.keyboard.type(" I recieve it.");
  const mark = app.locator(".cm-mark-mistake");
  await expect(mark).toHaveCount(1, { timeout: 5000 });
  await mark.click();
  await app.keyboard.press("Escape");
  await app.keyboard.press("Control+.");
  const card = app.locator(".cm-mark-card");
  await expect(card.locator(".cm-mark-suggestion")).toHaveCount(5);
  await expect(card.locator(".cm-mark-more")).toHaveText(/See 2 more/);
  await app.keyboard.press("m");
  await expect(card.locator(".cm-mark-suggestion")).toHaveCount(7);
  await expect(card.locator(".cm-mark-more")).toHaveCount(0);
  await app.keyboard.press("7");
  await expect.poll(() => textOf(app)).toContain("She walked home. I recite it.");

  // By clicking: See more, then the last.
  await endOf(app, "I recite it.");
  await app.keyboard.type(" I recieve more.");
  await expect(mark).toHaveCount(1, { timeout: 5000 });
  await mark.click();
  await card.locator(".cm-mark-more").click();
  await card.locator(".cm-mark-suggestion", { hasText: "recite" }).click();
  await expect.poll(() => textOf(app)).toContain("I recite it. I recite more.");
});

test("a Mark's Suggestion is accepted by clicking it on the card", async ({ app }) => {
  await onBackend(app, (b) => {
    b.vault.mods.Rain.push("dialogue");
  });
  await app.locator("#works li.work-entry", { hasText: "Rain" }).locator(".entry-name").click({ button: "right" });
  await app.locator("#menu button", { hasText: "Mods…" }).click();
  await app.locator("#mods button[value=done]").click();
  await endOf(app, "She walked home.");
  await app.keyboard.type(' "hey dudes" He said.');
  const mark = app.locator(".cm-mark-rule");
  await expect(mark).toHaveCount(1, { timeout: 5000 });
  await mark.click();
  await app.locator(".cm-mark-card .cm-mark-suggestion").first().click();
  await expect.poll(() => textOf(app)).toContain('She walked home. "hey dudes," he said.');
  await expect(app.locator(".cm-mark-rule")).toHaveCount(0);
});

test("a Mod hidden on this device leaves the Work's editor until it's shown again, and new Works' Mods are picked in Settings", async ({ app }) => {
  const openMods = async () => {
    await app.locator("#works li.work-entry", { hasText: "Rain" }).locator(".entry-name").click({ button: "right" });
    await app.locator("#menu button", { hasText: "Mods…" }).click();
  };
  const row = app.locator("#mods-list li.mod-row", { hasText: "Spellchecker" });
  await openMods();
  await row.locator("label", { hasText: "Spellchecker" }).locator("input").check();
  await expect.poll(() => onBackend(app, (b) => b.vault.mods.Rain)).toContain("spellcheck");
  await app.locator("#mods button[value=done]").click();
  await endOf(app, "She walked home.");
  await app.keyboard.type(" Teh rain.");
  await expect(app.locator(".cm-mark-mistake")).toHaveCount(1, { timeout: 5000 });

  // Hidden here: the Work still has it, for other devices, but this one leaves it out.
  await openMods();
  await row.locator("label.here input").check();
  await expect.poll(() => onBackend(app, (b) => b.vault.hiddenMods)).toEqual(["spellcheck"]);
  await expect(row).toContainText("This Work has it, but this device hides it.");
  expect(await onBackend(app, (b) => b.vault.mods.Rain)).toContain("spellcheck");
  await app.locator("#mods button[value=done]").click();
  await expect(app.locator(".cm-mark")).toHaveCount(0);

  // Shown again.
  await openMods();
  await row.locator("label.here input").uncheck();
  await expect.poll(() => onBackend(app, (b) => b.vault.hiddenMods)).toEqual([]);
  await app.locator("#mods button[value=done]").click();
  await expect(app.locator(".cm-mark-mistake")).toHaveCount(1, { timeout: 5000 });

  // New Works start with the Mods picked in Settings.
  await app.locator("#open-settings").click();
  await app.locator("#settings-tab-vault").click();
  await app.locator("#new-work-mods label", { hasText: "Grammar checker" }).locator("input").check();
  await expect.poll(() => onBackend(app, (b) => b.vault.newWorkMods)).toEqual(["grammar"]);
  await expect(app.locator("#new-work-mods")).toContainText("Rules for new Works");
});

// ---- Device sync (issue 03) ----

test("the Sync dialog makes an Invite: a QR code and a link, working once for 15 minutes", async ({ app }) => {
  await onBackend(app, (b) => {
    b.vault.invite = {
      link: "wrtier://join/0a1b2c",
      qr: `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240"><rect width="240" height="240"/></svg>`,
      expiresMs: Date.now() + 15 * 60 * 1000,
    };
  });
  await app.locator("#sync-status").click();
  await app.locator("#ds-invite").click();

  await expect(app.locator("#ds-invite-qr svg")).toBeVisible();
  await expect(app.locator("#ds-invite-link")).toHaveValue("wrtier://join/0a1b2c");
  await expect(app.locator("#ds-invite-note")).toContainText("Works once, for 15 minutes");
  expect(await onBackend(app, (b) => b.calls("make_invite").length)).toBe(1);
});

test("joining with a pasted Invite link: what went wrong is said, and joining says so", async ({ app }) => {
  await onBackend(app, (b) => {
    b.vault.joinRefusals["wrtier://join/elsewhere"] =
      "This Device doesn't hold that Vault's folder yet, and joining a Vault fresh isn't possible yet. Bring its folder here first (with Syncthing, for example), open it in wrtier, then open the Invite again.";
  });
  await app.locator("#sync-status").click();
  const link = app.locator("#ds-join-link");

  await link.fill("https://example.com/not-an-invite");
  await app.locator("#ds-join").click();
  await expect(app.locator("#sync-error")).toContainText("That isn't an Invite link");

  await link.fill("wrtier://join/elsewhere");
  await app.locator("#ds-join").click();
  await expect(app.locator("#sync-error")).toContainText("joining a Vault fresh isn't possible yet");

  await link.fill("  wrtier://join/0a1b2c \n");
  await app.locator("#ds-join").click();
  await expect(app.locator("#ds-join-done")).toContainText("Joined");
  await expect(app.locator("#sync-error")).toBeHidden();
  expect(await onBackend(app, (b) => b.calls("join_vault").map((c) => c.link))).toEqual([
    "https://example.com/not-an-invite",
    "wrtier://join/elsewhere",
    "wrtier://join/0a1b2c",
  ]);
});

test("a Device asking to join through an Invite is accepted, or not, by its name", async ({ app }) => {
  await onBackend(app, (b) => b.emit("device-sync-ask", { name: "Phone" }));
  await expect(app.locator("#ask-confirm-text")).toContainText("“Phone” asks to join this Vault");
  await app.locator("#ask-confirm-yes", { hasText: "Accept" }).click();
  await expect.poll(() => onBackend(app, (b) => b.calls("answer_join"))).toEqual([{ accept: true }]);

  await onBackend(app, (b) => b.emit("device-sync-ask", { name: "Tablet" }));
  await expect(app.locator("#ask-confirm-text")).toContainText("“Tablet” asks to join this Vault");
  await app.locator("#ask-confirm button", { hasText: "Cancel" }).click();
  await expect.poll(() => onBackend(app, (b) => b.calls("answer_join"))).toEqual([{ accept: true }, { accept: false }]);
});

test("the status line and the Sync dialog show Device sync's state beside Syncthing's", async ({ app }) => {
  // Off: the line is Syncthing's alone.
  await expect(app.locator("#sync-status")).toHaveText("Syncthing isn't running");

  await onBackend(app, (b) => {
    b.vault.deviceSync = {
      state: "synced",
      line: "Device sync: synced",
      devices: [{ name: "Phone", connected: true, refused: [] }, { name: "Desktop", connected: false, refused: [] }],
      notSynced: [],
      full: false,
    };
  });
  await app.locator("#sync-status").click();
  await expect(app.locator("#sync-status")).toHaveText("Syncthing isn't running · Device sync: synced");
  await expect(app.locator("#ds-line")).toHaveText("Device sync: synced");
  await expect(app.locator("#ds-devices li")).toHaveText([/Phone\s*Connected/, /Desktop\s*Not connected/]);
});

test("the Sync dialog lists Refused files under the Device that sent them, and files that don't sync", async ({ app }) => {
  // Whatever syncs, it says what doesn't.
  await app.locator("#sync-status").click();
  await expect(app.locator("#ds")).toContainText("Other files in the Vault's folder aren't synced.");
  await expect(app.locator("#ds-not-synced")).toBeHidden();
  await expect(app.locator("#ds-full")).toBeHidden();

  await onBackend(app, (b) => {
    b.vault.deviceSync = {
      state: "problem",
      line: "Device sync: refused a file from Phone",
      devices: [
        { name: "Phone", connected: true, refused: [{ path: "fonts/<b>Garamond</b>.ttf", reason: "not a font" }] },
        { name: "Desktop", connected: false, refused: [] },
      ],
      notSynced: [{ path: "Rain.images/map.png", reason: "larger than 50 megapixels" }],
      full: true,
    };
  });
  await expect(app.locator("#sync-status")).toHaveText("Syncthing isn't running · Device sync: refused a file from Phone");
  await expect(app.locator("#sync-status")).toHaveAttribute("data-state", "problem");
  const devices = app.locator("#ds-devices > li");
  await expect(devices.nth(0)).toContainText("Refused");
  await expect(devices.nth(0).locator("li")).toHaveText(["fonts/<b>Garamond</b>.ttf: not a font"]);
  await expect(devices.nth(1).locator("li")).toHaveCount(0);
  await expect(app.locator("#ds-not-synced li")).toHaveText(["Rain.images/map.png: larger than 50 megapixels"]);
  await expect(app.locator("#ds-full")).toContainText("disk is nearly full");
  await app.locator("#ds").screenshot({ path: process.env.SHOTS ? `${process.env.SHOTS}/device-sync.png` : undefined });
});

test("adding a picture or a theme too large to sync says so", async ({ app }) => {
  await onBackend(app, (b) => { b.vault.wontSync = "larger than 50 megapixels"; });
  await endOf(app, "She walked home.");
  await app.keyboard.press("Control+Alt+i");
  await expect(app.locator("#info")).toHaveText("“map.png” won't reach your other Devices: larger than 50 megapixels.");
  await expect.poll(() => textOf(app)).toContain('#image("map.png")'); // it's added all the same

  await onBackend(app, (b) => { b.vault.wontSync = "larger than 1 MiB"; });
  await app.locator("#open-settings").click();
  await app.locator("#import-theme").click();
  await expect(app.locator("#info")).toHaveText("“Sepia” won't reach your other Devices: larger than 1 MiB.");
});
