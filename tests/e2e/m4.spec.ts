import { mkdirSync } from "node:fs";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Browser, BrowserContext, Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { art, callRaw, chip, connect, fillPrompt, type Call, type Json } from "./helpers";

const SHOTS = "/tmp/cw-shots";

interface Session {
  client: Client;
  call: Call;
  ctxA: BrowserContext;
  ana: Page;
  bob: Page;
  screen: string;
  size: { w: number; h: number };
  phone: boolean;
  shot: (page: Page, name: string) => Promise<void>;
  close: () => Promise<void>;
}

/** One MCP client + two people (Ana, Bob) in two browser contexts. */
async function session(browser: Browser, testInfo: TestInfo): Promise<Session> {
  const { client, call } = await connect();
  const ctxA = await browser.newContext(testInfo.project.use);
  const ctxB = await browser.newContext(testInfo.project.use);
  const { url } = await call("open_canvas");
  const ana = await ctxA.newPage();
  const bob = await ctxB.newPage();
  const errors: string[] = [];
  for (const p of [ana, bob]) p.on("pageerror", (e) => errors.push(String(e)));
  await ana.goto(url);
  await bob.goto(url);
  await fillPrompt(ana, "Ana");
  await fillPrompt(bob, "Bob");
  for (const p of [ana, bob]) {
    await expect(art(p)).toBeVisible();
    await expect(chip(p)).toHaveText(/synced/i);
  }
  const first = await call("read_canvas", { format: "elements" });
  mkdirSync(SHOTS, { recursive: true });
  return {
    client,
    call,
    ctxA,
    ana,
    bob,
    screen: first.screen as string,
    size: first.size as { w: number; h: number },
    phone: testInfo.project.name === "phone",
    shot: async (page, name) => {
      await page.screenshot({ path: `${SHOTS}/m4-${testInfo.project.name}-${name}.png` });
    },
    close: async () => {
      expect(errors).toEqual([]);
      await ctxA.close();
      await ctxB.close();
      await client.close();
    },
  };
}

type Rect = { x: number; y: number; w: number; h: number };
type Size = { w: number; h: number };

const button = (x: number, y: number, label: string): Json => ({ op: "add", type: "btn", x, y, w: 140, h: 44, props: { label } });

/** Elements of a screen/variant (or a part), as the LLM sees them. */
const read = (s: Session, args: Json = {}): Promise<Json> => s.call("read_canvas", { format: "elements", screen: s.screen, ...args });
const elementsOf = async (s: Session, args: Json = {}): Promise<Json[]> => (await read(s, args)).elements;

/** The LLM adds elements with the base of a fresh read. */
async function llmAdd(s: Session, ops: Json[], args: Json = {}): Promise<Json[]> {
  const r = await read(s, args);
  const res = await s.call("edit_elements", { screen: s.screen, ...args, base: r.base, summary: "add", ops });
  expect(res.rejected).toEqual([]);
  return elementsOf(s, args);
}

const screensOf = async (s: Session): Promise<Json[]> => (await s.call("get_context")).screens;
const screenNames = async (s: Session): Promise<string[]> => (await screensOf(s)).map((x) => x.name as string);

// ---- pointer (same pattern as m2/m3) ----

async function settledBox(page: Page, selector: string) {
  const loc = page.locator(selector);
  let prev = await loc.boundingBox();
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(100);
    const cur = await loc.boundingBox();
    if (prev && cur && prev.x === cur.x && prev.y === cur.y && prev.width === cur.width) return cur;
    prev = cur;
  }
  return prev!;
}

interface Pointer {
  down(x: number, y: number): Promise<void>;
  moveTo(x: number, y: number): Promise<void>;
  up(): Promise<void>;
}

async function pointer(s: Session, page: Page): Promise<Pointer> {
  if (!s.phone) {
    return {
      down: async (x, y) => {
        await page.mouse.move(x, y);
        await page.mouse.down();
      },
      moveTo: async (x, y) => {
        await page.mouse.move(x, y, { steps: 8 });
      },
      up: async () => {
        await page.mouse.up();
      },
    };
  }
  const cdp = await page.context().newCDPSession(page);
  let at = { x: 0, y: 0 };
  const send = (type: string, pts: Array<{ x: number; y: number }>) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts });
  return {
    down: async (x, y) => {
      at = { x, y };
      await send("touchStart", [at]);
    },
    moveTo: async (x, y) => {
      const from = at;
      for (let i = 1; i <= 8; i++) {
        at = { x: from.x + ((x - from.x) * i) / 8, y: from.y + ((y - from.y) * i) / 8 };
        await send("touchMove", [at]);
      }
    },
    up: async () => {
      await send("touchEnd", []);
    },
  };
}

/** Client coordinates of a canvas point, from the live board box of a canvas of `size`. */
async function toClient(page: Page, size: Size, x: number, y: number) {
  const box = await settledBox(page, ".board");
  const zoom = box.width / size.w;
  return { x: box.x + x * zoom, y: box.y + y * zoom, zoom };
}

/** Tap (or click) a canvas point. */
async function tapAt(s: Session, page: Page, size: Size, x: number, y: number): Promise<void> {
  const c = await toClient(page, size, x, y);
  const p = await pointer(s, page);
  await p.down(c.x, c.y);
  await p.up();
}

/** Select the element under `at`, then drag it by (dx, dy) canvas px. */
async function dragBy(s: Session, page: Page, size: Size, at: { x: number; y: number }, dx: number, dy: number): Promise<void> {
  await tapAt(s, page, size, at.x, at.y);
  await expect(page.locator(".board .sel")).toBeVisible();
  const c = await toClient(page, size, at.x, at.y);
  const p = await pointer(s, page);
  await p.down(c.x, c.y);
  await p.moveTo(c.x + dx * c.zoom, c.y + dy * c.zoom);
  await p.up();
}

// ---- menu, panes, board ----

const switcher = (page: Page) => page.getByTestId("screen-switcher");
const menuBtn = (page: Page) => page.getByRole("button", { name: "Menu", exact: true });
const press = (s: Session, loc: Locator) => (s.phone ? loc.tap() : loc.click());

async function menuGo(page: Page, item: string): Promise<void> {
  await menuBtn(page).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

/** The panel a menu item opens: a bottom sheet on the phone, a main pane or a right-hand column on the desktop. */
function pane(s: Session, page: Page, label: string, kind: "main" | "side"): Locator {
  if (s.phone) return page.getByRole("dialog", { name: label, exact: true });
  return kind === "side" ? page.locator(`aside.panel.side[aria-label="${label}"]`) : page.locator(`section.pane[aria-label="${label}"]`);
}

const closePane = (box: Locator) => box.getByRole("button", { name: "Close", exact: true }).click();
const cards = (box: Locator) => box.getByTestId("board-card");
const card = (box: Locator, name: string) => cards(box).filter({ has: box.page().getByRole("heading", { name, exact: true }) });
const cardNames = (box: Locator) => box.getByTestId("board-card").getByRole("heading", { level: 3 }).allTextContents();
const tab = (page: Page, letter: string) => page.getByRole("tab", { name: new RegExp(`^${letter}`) });

/** Buttons and fields smaller than 44 x 44 CSS px (D33). */
async function small(root: Locator, what: string): Promise<string[]> {
  const out: string[] = [];
  const items = root.locator("button:visible, textarea:visible, input:visible:not([type=checkbox])");
  for (let i = 0; i < (await items.count()); i++) {
    const it = items.nth(i);
    const b = await it.boundingBox();
    if (!b) continue;
    if (b.width < 43.5 || b.height < 43.5) {
      const txt = ((await it.getAttribute("aria-label")) ?? (await it.innerText().catch(() => "")) ?? "").trim().slice(0, 30);
      out.push(`${what}: "${txt}" ${Math.round(b.width)}x${Math.round(b.height)}`);
    }
  }
  return out;
}

// ---- comments (D87) ----

const nav = (page: Page) => page.getByRole("navigation", { name: "Tools" });

/** Comment mode, drag a region of the shown canvas, post a comment for Claude. */
async function commentOn(s: Session, page: Page, r: Rect, text: string): Promise<void> {
  await nav(page).getByRole("button", { name: "Comment", exact: true }).click();
  await expect(page.locator(".hint-chip")).toHaveText("Drag to mark an area");
  const a = await toClient(page, s.size, r.x, r.y);
  const b = await toClient(page, s.size, r.x + r.w, r.y + r.h);
  const p = await pointer(s, page);
  await p.down(a.x, a.y);
  await p.moveTo(b.x, b.y);
  await p.up();
  const form = page.getByRole("dialog", { name: "New comment" });
  await expect(form).toBeVisible();
  await form.getByRole("textbox", { name: "Comment" }).fill(text);
  await form.getByRole("button", { name: "Post", exact: true }).click();
  await expect(form).toBeHidden();
  // posting opens the thread: close the panel again (the phone sheet covers the page)
  const box = threadsBox(s, page);
  await expect(box).toBeVisible();
  if (s.phone) await page.locator(".backdrop").click({ position: { x: 5, y: 5 } });
  else await nav(page).getByRole("button", { name: "Threads", exact: true }).click();
  await expect(box).toBeHidden();
}

const threadsBox = (s: Session, page: Page): Locator =>
  s.phone ? page.getByRole("dialog", { name: "Threads" }) : page.getByRole("complementary", { name: "Threads" });

// ---- tests ----

test("1: Ana adds a screen, Bob sees it; rename, duplicate, reorder, delete from the board", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const [first] = await screenNames(s);
    await expect(switcher(s.ana)).toHaveText(/ - 1 of 1$/);

    // add from the switcher
    await switcher(s.ana).click();
    await s.ana.getByRole("menuitem", { name: "+ Screen", exact: true }).click();
    await expect(switcher(s.ana)).toHaveText(/ - 2 of 2$/);
    await expect(switcher(s.bob)).toHaveText(/ - 1 of 2$/);
    await switcher(s.bob).click();
    await expect(s.bob.getByRole("menu", { name: "Screens" }).getByRole("menuitem")).toHaveCount(3);
    await s.shot(s.bob, "switcher");
    await s.bob.keyboard.press("Escape");
    await expect.poll(() => screenNames(s)).toHaveLength(2);
    const ctx = await screensOf(s);
    expect(ctx.map((x) => x.id)).toContain(s.screen);
    expect(ctx[0]!.name).toBe(first);

    // board
    await menuGo(s.ana, "All screens");
    const box = pane(s, s.ana, "All screens", "main");
    await expect(box).toBeVisible();
    await expect(cards(box)).toHaveCount(2);
    const second = (await cardNames(box))[1]!;
    await s.shot(s.ana, "board");

    // rename
    await card(box, second).getByRole("button", { name: "Rename", exact: true }).click();
    const field = box.getByRole("textbox", { name: "Screen name" });
    await field.fill("Checkout");
    await field.press("Enter");
    await expect.poll(() => screenNames(s)).toEqual([first, "Checkout"]);
    await expect(switcher(s.bob)).toHaveText(/ - 1 of 2$/);

    // duplicate: right after, with a "copy" name
    await card(box, "Checkout").getByRole("button", { name: "Duplicate", exact: true }).click();
    await expect(cards(box)).toHaveCount(3);
    await expect.poll(() => screenNames(s)).toEqual([first, "Checkout", "Checkout copy"]);
    await expect.poll(() => cardNames(box)).toEqual([first, "Checkout", "Checkout copy"]);

    // reorder: the copy one step left
    await card(box, "Checkout copy").getByRole("button", { name: "Move left", exact: true }).click();
    await expect.poll(() => screenNames(s)).toEqual([first, "Checkout copy", "Checkout"]);
    await expect.poll(() => cardNames(box)).toEqual([first, "Checkout copy", "Checkout"]);
    await s.shot(s.ana, "board-reordered");

    // delete asks first
    await card(box, "Checkout copy").getByRole("button", { name: "Delete", exact: true }).click();
    await card(box, "Checkout copy").getByRole("button", { name: "Confirm delete", exact: true }).click();
    await expect(cards(box)).toHaveCount(2);
    await expect.poll(() => screenNames(s)).toEqual([first, "Checkout"]);
    await expect(switcher(s.bob)).toHaveText(/ - 1 of 2$/);
  } finally {
    await s.close();
  }
});

test("2: the LLM adds a screen and fills it, Ana's open board shows it rendered", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    await menuGo(s.ana, "All screens");
    const box = pane(s, s.ana, "All screens", "main");
    await expect(cards(box)).toHaveCount(1);

    const added = await s.call("manage_screens", { action: "add", name: "Pricing", summary: "add Pricing" });
    await expect(cards(box)).toHaveCount(2);
    await expect(card(box, "Pricing").getByTestId("thumb")).toBeVisible();
    await expect(switcher(s.bob)).toHaveText(/ - 1 of 2$/);

    const r = await s.call("read_canvas", { format: "elements", screen: added.screen });
    const res = await s.call("edit_elements", {
      screen: added.screen,
      base: r.base,
      summary: "fill Pricing",
      ops: [button(20, 120, "Subscribe")],
    });
    expect(res.rejected).toEqual([]);
    await expect(card(box, "Pricing").getByTestId("thumb")).toContainText("Subscribe");
    await expect(card(box, "Pricing")).toHaveAttribute("data-screen", added.screen);
    await s.shot(s.ana, "board-llm-screen");

    const ctx = (await screensOf(s)).find((x) => x.id === added.screen)!;
    expect(ctx.name).toBe("Pricing");
    expect(ctx.elementCount).toBe(1);
  } finally {
    await s.close();
  }
});

test("3: variants view: three columns, badges, compare side by side, tick C then A, Pick", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    await llmAdd(s, [button(20, 120, "Pay")]);
    const b = (await s.call("manage_variants", { action: "create", screen: s.screen, summary: "variant B" })).variant as string;
    const c = (await s.call("manage_variants", { action: "create", screen: s.screen, summary: "variant C" })).variant as string;
    expect(new Set([b, c]).size).toBe(2);

    // B differs from main: a changed label and a new element
    const rb = await read(s, { variant: b });
    expect(rb.elements).toHaveLength(1);
    const edit = await s.call("edit_elements", {
      screen: s.screen,
      variant: b,
      base: rb.base,
      summary: "B differs",
      ops: [{ op: "update", id: rb.elements[0].id, set: { props: { label: "Pay B" } } }, button(20, 300, "Extra")],
    });
    expect(edit.rejected).toEqual([]);
    await s.call("manage_variants", { action: "recommend", screen: s.screen, variant: b, summary: "B is better" });

    // Ana comments on the extra button of B (D87: it moves to the new main when B is deleted)
    await tab(s.ana, "B").click();
    await expect(tab(s.ana, "B")).toHaveAttribute("aria-selected", "true");
    await commentOn(s, s.ana, { x: 10, y: 290, w: 160, h: 64 }, "Move the extra button");
    const onB = await s.call("list_comments", {});
    expect(onB).toHaveLength(1);
    expect(onB[0]).toMatchObject({ variant: b, status: "open" });
    expect(onB[0].elementIds.length).toBeGreaterThan(0);
    await tab(s.ana, "A").click();

    await menuGo(s.ana, "Variants");
    const box = pane(s, s.ana, "Variants", "main");
    await expect(box).toBeVisible();
    const view = box.getByTestId("variants-view");
    const cols = view.getByTestId("variant-col");
    await expect(cols).toHaveCount(3);
    const col = (letter: string) => view.locator(`[data-testid="variant-col"][data-letter="${letter}"]`);
    await expect(view.getByTestId("badge-prefers")).toHaveCount(1);
    await expect(col("B").getByTestId("badge-prefers")).toHaveText("Claude prefers");
    await expect(view.getByTestId("badge-main")).toHaveCount(1);
    await expect(col("A").getByTestId("badge-main")).toBeVisible();
    await expect(col("B").getByTestId("thumb")).toContainText("Pay B");
    await expect(col("A").getByTestId("thumb")).toContainText("Pay");
    // D85: one checkbox per column (44 px target), one Pick button; no per-column Pick, no Keep all, no Discard all
    for (const name of ["Keep all as screens", "Discard all"]) await expect(box.getByRole("button", { name, exact: false })).toHaveCount(0);
    await expect(box.getByRole("button", { name: /^Pick [ABC]$/ })).toHaveCount(0);
    await expect(view.getByRole("checkbox")).toHaveCount(3);
    for (const l of ["A", "B", "C"]) {
      const target = await col(l).locator(".var-tick").boundingBox();
      expect(target!.height).toBeGreaterThanOrEqual(43.5);
      expect(target!.width).toBeGreaterThanOrEqual(43.5);
    }
    const pick = box.getByRole("button", { name: "Pick", exact: true });
    await expect(pick).toBeDisabled();

    // D88: compare two variants side by side at the same scale, no highlighting
    await box.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(box.getByRole("button", { name: "Compare", exact: true })).toHaveAttribute("aria-pressed", "true");
    const sides = box.getByTestId("compare-side");
    await expect(sides).toHaveCount(2);
    await expect(sides.nth(0)).toContainText("Pay");
    await expect(sides.nth(1).getByTestId("thumb")).toContainText("Pay B");
    await box.getByRole("combobox", { name: "Compare right" }).selectOption({ label: "C" });
    await expect(sides.nth(1).getByTestId("thumb")).not.toContainText("Pay B");
    await box.getByRole("combobox", { name: "Compare right" }).selectOption({ label: "B" });
    const w0 = (await sides.nth(0).getByTestId("thumb").boundingBox())!;
    const w1 = (await sides.nth(1).getByTestId("thumb").boundingBox())!;
    expect(Math.abs(w0.width - w1.width)).toBeLessThan(1);
    expect(Math.abs(w0.height - w1.height)).toBeLessThan(1);
    await expect(box.locator('[data-testid^="outline-"]')).toHaveCount(0);
    await s.ana.screenshot({ path: `${SHOTS}/m4-d85-${testInfo.project.name}-compare.png` });
    await box.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(sides).toHaveCount(0);

    // tick C, then A: C becomes main, A stays, B (unticked) is deleted after a confirm
    await col("C").getByRole("checkbox", { name: "Keep C" }).check();
    await col("A").getByRole("checkbox", { name: "Keep A" }).check();
    await expect(col("C").getByTestId("tick-note")).toHaveText("Keep - will be main");
    await expect(col("A").getByTestId("tick-note")).toHaveText("Keep - stays a variant");
    await expect(col("B").getByTestId("tick-note")).toHaveText("Keep");
    await s.ana.screenshot({ path: `${SHOTS}/m4-d85-${testInfo.project.name}-variants.png` });
    await pick.click();
    const confirm = box.getByRole("alertdialog", { name: "Delete 1 variant?" });
    await expect(confirm).toBeVisible();
    expect((await read(s, { variant: b })).variant).toBe(b); // nothing deleted before the confirm
    await s.ana.screenshot({ path: `${SHOTS}/m4-d85-${testInfo.project.name}-confirm.png` });
    await confirm.getByRole("button", { name: "Confirm delete", exact: true }).click();
    await expect(box).toBeHidden();

    await expect.poll(async () => ((await screensOf(s))[0] as Json).main).toBe(c);
    const shown = (await screensOf(s))[0] as Json;
    expect(shown.variants.map((v: Json) => v.id).sort()).toEqual(["main", c].sort());
    expect((await read(s)).variant).toBe(c);
    // letters follow the order of the variants that are left: A (old main) and B (the old C, now main)
    await expect(s.ana.getByRole("tab")).toHaveCount(2);
    await expect(tab(s.ana, "B")).toHaveAttribute("aria-selected", "true");
    await expect(tab(s.ana, "B")).toContainText("main");
    await expect(tab(s.bob, "B")).toContainText("main");
    await expect(tab(s.bob, "A")).not.toContainText("main");
    await expect(tab(s.bob, "C")).toHaveCount(0);

    // D87: the comment on B moved to the new main as an area comment
    const moved = await s.call("list_comments", {});
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({ variant: c, status: "open", elementIds: [], body: "Move the extra button" });
  } finally {
    await s.close();
  }
});

test("3b: switcher ⋯ menu: rename, duplicate, move, delete; a deleted screen's thread is resolved and listed", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const s = await session(browser, testInfo);
  try {
    const [first] = await screenNames(s);
    const two = (await s.call("manage_screens", { action: "add", name: "Second", summary: "second" })).screen as string;
    await expect.poll(() => screenNames(s)).toEqual([first, "Second"]);
    const page = s.ana;
    // after the CDP touch drag of the comment, Playwright's tap gets no click on the phone: use clicks from here on
    const press = (_s: Session, loc: Locator) => loc.click();

    // Ana opens Second and comments on it
    await press(s, switcher(page));
    await press(s, page.getByRole("menuitem", { name: "Second", exact: true }));
    await expect(switcher(page)).toHaveText(/Second - 2 of 2$/);
    await commentOn(s, page, { x: 20, y: 100, w: 120, h: 60 }, "Is this screen needed?");
    const before = await s.call("list_comments", {});
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ screen: two, status: "open", containerGone: false });

    const more = (name: string) => page.getByRole("button", { name: `More for ${name}`, exact: true });
    const item = (name: string) => page.getByRole("menuitem", { name, exact: true });
    const openMore = async (name: string) => {
      if (!(await page.getByRole("menu", { name: "Screens" }).isVisible())) await press(s, switcher(page));
      await press(s, more(name));
    };

    // the ⋯ button is a 44 px target
    await press(s, switcher(page));
    const b = (await more("Second").boundingBox())!;
    expect(b.width).toBeGreaterThanOrEqual(43.5);
    expect(b.height).toBeGreaterThanOrEqual(43.5);
    await expect(more(first!)).toBeVisible();
    await press(s, more("Second"));
    for (const name of ["Rename", "Duplicate", "Move up", "Move down", "Delete"]) {
      const it = item(name);
      await expect(it).toBeVisible();
      const r = (await it.boundingBox())!;
      expect(r.height).toBeGreaterThanOrEqual(43.5);
    }
    await expect(item("Move down")).toBeDisabled();
    await expect(item("Move up")).toBeEnabled();
    await page.screenshot({ path: `${SHOTS}/m4-d85-${testInfo.project.name}-switcher-more.png` });

    // rename
    await press(s, item("Rename"));
    const field = page.getByRole("textbox", { name: "Screen name" });
    await field.fill("Checkout");
    await field.press("Enter");
    await expect.poll(() => screenNames(s)).toEqual([first, "Checkout"]);

    // duplicate: right after, "<name> copy"
    await openMore("Checkout");
    await press(s, item("Duplicate"));
    await expect.poll(() => screenNames(s)).toEqual([first, "Checkout", "Checkout copy"]);

    // move up, then down
    await openMore("Checkout copy");
    await press(s, item("Move up"));
    await expect.poll(() => screenNames(s)).toEqual([first, "Checkout copy", "Checkout"]);
    await openMore("Checkout copy");
    await press(s, item("Move down"));
    await expect.poll(() => screenNames(s)).toEqual([first, "Checkout", "Checkout copy"]);

    // delete asks first; Cancel keeps it
    await openMore("Checkout copy");
    await press(s, item("Delete"));
    await expect(page.getByRole("alertdialog", { name: "Delete Checkout copy?" })).toBeVisible();
    await press(s, page.getByRole("button", { name: "Cancel", exact: true }));
    expect(await screenNames(s)).toHaveLength(3);
    await openMore("Checkout copy");
    await press(s, item("Delete"));
    await press(s, page.getByRole("button", { name: "Confirm delete", exact: true }));
    await expect.poll(() => screenNames(s)).toEqual([first, "Checkout"]);
    await expect(switcher(s.bob)).toHaveText(/ of 2$/);

    // delete the screen with the comment
    await openMore("Checkout");
    await press(s, item("Delete"));
    await press(s, page.getByRole("button", { name: "Confirm delete", exact: true }));
    await expect.poll(() => screenNames(s)).toEqual([first]);

    // the LLM still lists the thread, resolved and flagged; nothing is open
    expect(await s.call("list_comments", {})).toEqual([]);
    const done = await s.call("list_comments", { status: "resolved" });
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ id: before[0].id, screen: two, status: "resolved", body: "Is this screen needed?", containerGone: true });

    // the thread list shows it under resolved with a note
    if (await page.getByRole("menu", { name: "Screens" }).isVisible()) await page.keyboard.press("Escape");
    const box = threadsBox(s, page);
    if (!(await box.isVisible())) await nav(page).getByRole("button", { name: "Threads", exact: true }).click();
    await expect(box).toBeVisible();
    await box.getByRole("checkbox", { name: /Show resolved/ }).check();
    const row = box.getByRole("button", { name: /Is this screen needed\?/ });
    await expect(row).toContainText("Screen deleted");
    await s.ana.screenshot({ path: `${SHOTS}/m4-d85-${testInfo.project.name}-screen-deleted.png` });
    await row.click();
    await expect(box.getByTestId("gone-note")).toHaveText("Screen deleted");
    await expect(box.getByRole("textbox", { name: "Reply" })).toHaveCount(0);
  } finally {
    await s.close();
  }
});

test("4: variant tabs: Ana edits B, main stays untouched", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    await llmAdd(s, [button(20, 120, "Pay")]);
    await expect(art(s.ana)).toContainText("Pay");
    await expect(s.ana.getByRole("tablist", { name: "Variants" })).toHaveCount(0);
    const b = (await s.call("manage_variants", { action: "create", screen: s.screen, summary: "variant B" })).variant as string;

    for (const p of [s.ana, s.bob]) {
      await expect(p.getByRole("tab")).toHaveCount(2);
      await expect(tab(p, "A")).toContainText("main");
      await expect(tab(p, "A")).toHaveAttribute("aria-selected", "true");
    }
    await tab(s.ana, "B").click();
    await expect(tab(s.ana, "B")).toHaveAttribute("aria-selected", "true");
    await expect(tab(s.bob, "A")).toHaveAttribute("aria-selected", "true");
    await s.shot(s.ana, "tabs");

    await dragBy(s, s.ana, s.size, { x: 90, y: 142 }, 0, 40);
    await expect.poll(async () => (await elementsOf(s, { variant: b }))[0]!.rect.y).not.toBe(120);
    const main = await elementsOf(s);
    expect(main).toHaveLength(1);
    expect((main[0]!.rect as Rect).y).toBe(120);
    const varB = await elementsOf(s, { variant: b });
    expect((varB[0]!.rect as Rect).y).toBeGreaterThan(120);

    // main is still the main variant and still shows the old position
    expect((await read(s)).variant).not.toBe(b);
    await tab(s.ana, "A").click();
    await expect(tab(s.ana, "A")).toHaveAttribute("aria-selected", "true");
    await s.shot(s.ana, "tabs-main");

    // + Variant copies the current variant
    await s.ana.getByRole("button", { name: "Add variant", exact: true }).click();
    await expect(s.ana.getByRole("tab")).toHaveCount(3);
    await expect(tab(s.bob, "C")).toBeVisible();
    const all = await s.call("read_canvas", { format: "elements", screen: s.screen, variant: "*" });
    expect(all.variants).toHaveLength(3);
  } finally {
    await s.close();
  }
});

test("5: parts: one part on two screens, Ana edits it, both follow; inlined ids are read only", async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const s = await session(browser, testInfo);
  try {
    const created = await s.call("manage_parts", { action: "create", name: "Header", w: 390, h: 96, summary: "header" });
    const part = created.part as string;
    const partSize = { w: 390, h: 96 };
    const pr = await s.call("read_canvas", { format: "elements", part });
    expect(pr.part).toBe(part);
    const filled = await s.call("edit_elements", { part, base: pr.base, summary: "logo", ops: [button(10, 10, "Logo")] });
    expect(filled.rejected).toEqual([]);

    const two = (await s.call("manage_screens", { action: "add", name: "Second", summary: "second" })).screen as string;
    const p1 = await s.call("manage_parts", { action: "place", part, screen: s.screen, x: 0, y: 20, summary: "place 1" });
    const p2 = await s.call("manage_parts", { action: "place", part, screen: two, x: 0, y: 20, summary: "place 2" });
    expect(p1.instance).toContain(s.screen);
    expect(p2.instance).toContain(two);

    // Ana on screen 1, Bob on screen 2: both render the part
    await expect(art(s.ana)).toContainText("Logo");
    await expect(s.ana.getByTestId("part-instance")).toHaveCount(1);
    await switcher(s.bob).click();
    await s.bob.getByRole("menuitem", { name: "Second", exact: true }).click();
    await expect(switcher(s.bob)).toHaveText(/Second - 2 of 2$/);
    await expect(art(s.bob)).toContainText("Logo");
    await expect(s.bob.getByTestId("part-instance")).toHaveCount(1);
    const bobBefore = await art(s.bob).innerHTML();
    await s.shot(s.ana, "part-screen");

    // the LLM sees inlined, read-only elements and the instance
    const sc = await read(s);
    expect(sc.instances).toHaveLength(1);
    expect(sc.instances[0].partId).toBe(part);
    const inl = (sc.elements as Json[]).filter((e) => e.readOnly === true);
    expect(inl).toHaveLength(1);
    expect(inl[0]!.id).toMatch(new RegExp(`^${s.screen}/[^/]+/${part}:`));
    expect(inl[0]!.rect.x).toBe(10);
    expect(inl[0]!.rect.y).toBe(30);

    // edit_elements on an inlined id is rejected, with a hint to use the part
    const rej = await callRaw(s.client, "edit_elements", {
      screen: s.screen,
      base: sc.base,
      summary: "move inlined",
      ops: [{ op: "update", id: inl[0]!.id, set: { x: 50 } }],
    });
    expect(rej.text).toContain(`belongs to part ${part}`);
    expect(rej.text).toContain("part:");
    expect((await elementsOf(s)).find((e) => e.readOnly)!.rect.x).toBe(10);

    // Ana selects the instance and opens the part from its bar
    await tapAt(s, s.ana, s.size, 60, 50);
    if (s.phone) await expect(s.ana.getByRole("dialog", { name: "Part: Header", exact: true })).toBeVisible();
    else await expect(s.ana.getByTestId("part-bar-name")).toHaveText("Part: Header");
    await s.shot(s.ana, "part-selected");
    await s.ana.getByRole("button", { name: "Edit part", exact: true }).click();
    await expect(s.ana.getByTestId("part-title")).toHaveText("Part: Header");
    await expect(art(s.ana)).toContainText("Logo");
    await expect(s.ana.getByTestId("part-instance")).toHaveCount(0);
    await s.shot(s.ana, "part-open");

    // move the part's button 100 px to the right
    await dragBy(s, s.ana, partSize, { x: 80, y: 32 }, 100, 0);
    await expect.poll(async () => (await elementsOf(s, { screen: undefined, part }))[0]!.rect.x).toBeGreaterThan(10);

    // both screens follow live
    await expect.poll(async () => (await elementsOf(s)).find((e) => e.readOnly)!.rect.x).toBeGreaterThan(10);
    await expect.poll(async () => (await elementsOf(s, { screen: two })).find((e) => e.readOnly)!.rect.x).toBeGreaterThan(10);
    await expect.poll(() => art(s.bob).innerHTML()).not.toBe(bobBefore);
    await expect(art(s.bob)).toContainText("Logo");

    // back to the screen
    await s.ana.getByRole("button", { name: /^Back to / }).click();
    await expect(switcher(s.ana)).toHaveText(/ - 1 of 2$/);
    await expect(s.ana.getByTestId("part-instance")).toHaveCount(1);
    await expect(art(s.ana)).toContainText("Logo");
    await s.shot(s.ana, "part-back");

    // the Parts panel lists it and opens it too
    await menuGo(s.ana, "Parts");
    const box = pane(s, s.ana, "Parts", "side");
    await expect(box.getByTestId("part-row")).toHaveCount(1);
    await expect(box.getByTestId("part-row")).toContainText("Header");
    await expect(box.getByTestId("part-row")).toContainText("used on 2 screens");
    await box.getByRole("button", { name: "Open part Header", exact: true }).click();
    await expect(s.ana.getByTestId("part-title")).toHaveText("Part: Header");
  } finally {
    await s.close();
  }
});

test("6: .wf drawer: text matches read_canvas, a click on a line selects, Copy works", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    if (!s.phone) await s.ctxA.grantPermissions(["clipboard-read", "clipboard-write"]);
    const [pay] = await llmAdd(s, [button(20, 300, "Pay"), button(20, 380, "Cancel")]);
    const part = (await s.call("manage_parts", { action: "create", name: "Header", w: 390, h: 96, summary: "header" })).part as string;
    const pr = await s.call("read_canvas", { format: "elements", part });
    await s.call("edit_elements", { part, base: pr.base, summary: "logo", ops: [button(10, 10, "Logo")] });
    await s.call("manage_parts", { action: "place", part, screen: s.screen, x: 0, y: 20, summary: "place" });
    await expect(art(s.ana)).toContainText("Logo");

    // closed by default (D21)
    const box = pane(s, s.ana, ".wf", "side");
    await expect(box).toHaveCount(0);
    await menuGo(s.ana, "View .wf");
    await expect(box).toBeVisible();
    await expect(box).toContainText("Read only");
    await expect(box).toContainText("Read only. Change it on the canvas or ask Claude.");
    await s.shot(s.ana, "wf");

    // same text as the server generates (parts inlined)
    const wf = await s.call("read_canvas", { format: "wf", screen: s.screen });
    const lines = box.getByTestId("wf-line").locator("code");
    await expect(lines.first()).toBeVisible();
    const shown = (await lines.allTextContents()).join("\n").trimEnd();
    expect(shown).toBe((wf.text as string).trimEnd());
    expect(shown).toContain("Logo");
    expect(shown).toContain("Pay");

    // a click on a line selects its element
    const payLine = box.getByTestId("wf-line").filter({ hasText: "Pay" });
    await expect(payLine).toHaveCount(1);
    await press(s, payLine);
    await expect(payLine).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(async () => (await s.call("get_context")).online.find((u: Json) => u.name === "Ana")?.selection ?? [])
      .toContain(pay!.id);

    // an inlined line selects the instance
    const logoLine = box.getByTestId("wf-line").filter({ hasText: "Logo" });
    await press(s, logoLine);
    const instance = (await read(s)).instances[0].id as string;
    await expect
      .poll(async () => (await s.call("get_context")).online.find((u: Json) => u.name === "Ana")?.selection ?? [])
      .toEqual([instance]);
    await expect(logoLine).toHaveAttribute("aria-pressed", "true");

    // Copy
    await box.getByRole("button", { name: "Copy", exact: true }).click();
    if (!s.phone) {
      await expect(box.getByRole("status")).toHaveText("Copied");
      expect((await s.ana.evaluate(() => navigator.clipboard.readText())).trimEnd()).toBe((wf.text as string).trimEnd());
    }
    await expect(box.getByRole("button", { name: "Copy", exact: true })).toBeVisible();

    // live: an LLM edit shows in the open drawer
    await llmAdd(s, [button(20, 460, "Refund")]);
    await expect(box.getByTestId("wf-text")).toContainText("Refund");

    await closePane(box);
    await expect(box).toHaveCount(0);
  } finally {
    await s.close();
  }
});

test("7: stale base: a human edit in B after the read rejects delete; a fresh read lets it through", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    await llmAdd(s, [button(20, 120, "Pay")]);
    const b = (await s.call("manage_variants", { action: "create", screen: s.screen, summary: "variant B" })).variant as string;
    const old = await read(s, { variant: b });
    await expect(tab(s.ana, "B")).toBeVisible();

    // Ana edits an element in B after the LLM read
    await tab(s.ana, "B").click();
    await expect(tab(s.ana, "B")).toHaveAttribute("aria-selected", "true");
    await dragBy(s, s.ana, s.size, { x: 90, y: 142 }, 0, 40);
    await expect.poll(async () => (await elementsOf(s, { variant: b }))[0]!.rect.y).not.toBe(120);

    const stale = await callRaw(s.client, "manage_variants", { action: "delete", screen: s.screen, variant: b, base: old.base, summary: "drop B" });
    expect(stale.isError).toBe(true);
    expect(stale.text).toMatch(/human/i);
    const same = await screensOf(s);
    expect(same[0]!.variants).toHaveLength(2);
    await expect(tab(s.ana, "B")).toBeVisible();
    await s.shot(s.ana, "stale-base");

    // the same rule for to_screen
    const stale2 = await callRaw(s.client, "manage_variants", { action: "to_screen", screen: s.screen, variant: b, base: old.base, summary: "B as screen" });
    expect(stale2.isError).toBe(true);
    expect((await screensOf(s)).length).toBe(1);

    // no base at all is an error too
    const none = await callRaw(s.client, "manage_variants", { action: "delete", screen: s.screen, variant: b, summary: "drop B" });
    expect(none.isError).toBe(true);

    // after a fresh read the delete goes through
    await tab(s.ana, "A").click();
    const fresh = await read(s, { variant: b });
    const ok = await s.call("manage_variants", { action: "delete", screen: s.screen, variant: b, base: fresh.base, summary: "drop B" });
    expect(ok.variants).toHaveLength(1);
    await expect(s.ana.getByRole("tablist", { name: "Variants" })).toHaveCount(0);
    await expect(s.bob.getByRole("tablist", { name: "Variants" })).toHaveCount(0);
    await expect(art(s.ana)).toContainText("Pay");
  } finally {
    await s.close();
  }
});

test("8: menu, board, variants, parts and .wf work from the menu; touch targets are 44 px", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const s = await session(browser, testInfo);
  try {
    await llmAdd(s, [button(20, 120, "Pay")]);
    await s.call("manage_variants", { action: "create", screen: s.screen, summary: "variant B" });
    await s.call("manage_parts", { action: "create", name: "Header", summary: "header" });
    await expect(tab(s.ana, "B")).toBeVisible();
    const bad: string[] = [];
    const page = s.ana;

    // the single menu
    await menuBtn(page).click();
    const menu = page.getByRole("menu", { name: "Menu" });
    await expect(menu).toBeVisible();
    // M5 (D89): Timeline, Export (and on the phone Undo my last change) are live; M6: Share public link, and on the desktop Open on phone
    const live = [
      "All screens",
      "Variants",
      "Parts",
      "View .wf",
      "Timeline",
      "Export",
      ...(s.phone ? ["Undo my last change", "Share public link"] : ["Open on phone", "Share public link"]),
    ];
    const soon: string[] = [];
    for (const name of live) await expect(menu.getByRole("menuitem", { name, exact: true })).toBeEnabled();
    for (const name of soon) await expect(menu.getByRole("menuitem", { name, exact: true })).toBeDisabled();
    await expect(menu.getByRole("menuitem")).toHaveCount(live.length + soon.length);
    await s.shot(page, "menu");
    if (s.phone) bad.push(...(await small(menu, "menu")));
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    // the screen switcher and the variant tabs
    await press(s, switcher(page));
    const sw = page.getByRole("menu", { name: "Screens" });
    await expect(sw).toBeVisible();
    if (s.phone) bad.push(...(await small(sw, "switcher")));
    await page.keyboard.press("Escape");
    if (s.phone) bad.push(...(await small(page.getByRole("tablist", { name: "Variants" }), "tabs")));
    if (s.phone) bad.push(...(await small(switcher(page).locator(".."), "switcher button")));

    // each panel opens from the menu and closes again
    const open = async (item: string, label: string, kind: "main" | "side"): Promise<Locator> => {
      await press(s, menuBtn(page));
      await press(s, page.getByRole("menuitem", { name: item, exact: true }));
      const box = pane(s, page, label, kind);
      await expect(box).toBeVisible();
      return box;
    };

    const board = await open("All screens", "All screens", "main");
    await expect(cards(board)).toHaveCount(1);
    if (s.phone) {
      await expect(board).toHaveClass(/sheet/);
      bad.push(...(await small(board, "board")));
    }
    await s.shot(page, "sheet-board");
    await press(s, card(board, (await cardNames(board))[0]!).getByRole("button", { name: "Duplicate", exact: true }));
    await expect(cards(board)).toHaveCount(2);
    await press(s, board.getByRole("button", { name: "Close", exact: true }));
    await expect(board).toHaveCount(0);

    const variants = await open("Variants", "Variants", "main");
    await expect(variants.getByTestId("variant-col")).toHaveCount(2);
    if (s.phone) {
      await expect(variants).toHaveClass(/sheet/);
      await expect(variants.locator(".var-cols")).toHaveClass(/snap/);
      bad.push(...(await small(variants, "variants")));
    }
    await s.shot(page, "sheet-variants");
    await press(s, variants.getByRole("button", { name: "Compare", exact: true }));
    await expect(variants.getByRole("button", { name: "Compare", exact: true })).toHaveAttribute("aria-pressed", "true");
    await press(s, variants.getByRole("button", { name: "Close", exact: true }));
    await expect(variants).toHaveCount(0);

    const parts = await open("Parts", "Parts", "side");
    await expect(parts.getByTestId("part-row")).toHaveCount(1);
    if (s.phone) {
      await expect(parts).toHaveClass(/sheet/);
      bad.push(...(await small(parts, "parts")));
    }
    await s.shot(page, "sheet-parts");
    await press(s, parts.getByRole("button", { name: "+ Part", exact: true }));
    await expect(parts.getByTestId("part-row")).toHaveCount(2);
    await expect.poll(async () => (await s.call("get_context")).parts.length).toBe(2);
    await press(s, parts.getByRole("button", { name: "Close", exact: true }));
    await expect(parts).toHaveCount(0);

    const wf = await open("View .wf", ".wf", "side");
    await expect(wf.getByTestId("wf-text")).toContainText("Pay");
    if (s.phone) {
      await expect(wf).toHaveClass(/sheet/);
      bad.push(...(await small(wf, "wf")));
    }
    await s.shot(page, "sheet-wf");
    await press(s, wf.getByRole("button", { name: "Close", exact: true }));
    await expect(wf).toHaveCount(0);

    expect(bad).toEqual([]);
  } finally {
    await s.close();
  }
});

test("9: several screens: a deleted shown variant falls back to its own screen's main; ticks and a confirm do not follow to another screen", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const s = await session(browser, testInfo);
  try {
    const [first] = await screenNames(s);
    // both screens have a variant with the id "main"
    await s.call("manage_variants", { action: "create", screen: s.screen, summary: "first B" });
    const two = (await s.call("manage_screens", { action: "add", name: "Second", summary: "second" })).screen as string;
    await expect.poll(() => screenNames(s)).toEqual([first, "Second"]);
    await llmAdd(s, [button(20, 120, "OnSecond")], { screen: two });
    const b = (await s.call("manage_variants", { action: "create", screen: two, summary: "second B" })).variant as string;

    const page = s.ana;
    await switcher(page).click();
    await page.getByRole("menuitem", { name: "Second", exact: true }).click();
    await expect(switcher(page)).toHaveText(/Second - 2 of 2$/);
    await tab(page, "B").click();
    await expect(tab(page, "B")).toHaveAttribute("aria-selected", "true");

    // the shown variant B of Second is deleted: Ana stays on Second (its main), not on the first screen
    const base = (await read(s, { screen: two })).base;
    await s.call("manage_variants", { action: "delete", screen: two, variant: b, base, summary: "drop B" });
    await expect.poll(async () => ((await screensOf(s)).find((x) => x.id === two) as Json).variants.length).toBe(1);
    await expect(switcher(page)).toHaveText(/Second - 2 of 2$/);
    await expect(art(page)).toContainText("OnSecond");
    await s.shot(page, "variant-deleted-stays");

    // Variants view of Second: tick A and open the confirm
    await s.call("manage_variants", { action: "create", screen: two, summary: "second C" });
    await menuGo(page, "Variants");
    const box = pane(s, page, "Variants", "main");
    await expect(box).toBeVisible();
    await expect(box.getByTestId("variant-col")).toHaveCount(2);
    await box.getByRole("checkbox", { name: "Keep A" }).check();
    await box.getByRole("button", { name: "Pick", exact: true }).click();
    await expect(box.getByRole("alertdialog", { name: "Delete 1 variant?" })).toBeVisible();

    // Second is deleted by someone else: the view falls back to the first screen, whose variants view starts clean
    const fresh = (await read(s)).base;
    await s.call("manage_screens", { action: "delete", screen: two, base: fresh, summary: "drop Second" });
    await expect(switcher(page)).toHaveText(/ - 1 of 1$/);
    await expect(box.getByTestId("variant-col")).toHaveCount(2);
    await expect(box.getByRole("checkbox", { name: "Keep A" })).not.toBeChecked();
    await expect(box.getByRole("alertdialog")).toHaveCount(0);
    await expect(box.getByRole("button", { name: "Pick", exact: true })).toBeDisabled();
    expect((await screensOf(s)).map((x) => x.id)).toEqual([s.screen]);
    expect(((await screensOf(s))[0] as Json).variants).toHaveLength(2);
  } finally {
    await s.close();
  }
});
