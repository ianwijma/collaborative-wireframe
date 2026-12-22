import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Browser, BrowserContext, Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { art, chip, connect, fillPrompt, type Call, type Json } from "./helpers";

const SHOTS = "/tmp/cw-shots";

interface Session {
  client: Client;
  call: Call;
  home: string;
  url: string;
  ctxA: BrowserContext;
  ana: Page;
  bob: Page;
  screen: string;
  size: { w: number; h: number };
  phone: boolean;
  close: (opts?: { keepClient?: boolean }) => Promise<void>;
}

/** One MCP client (own temp CW_HOME) + two people (Ana, Bob) in two browser contexts. */
async function session(browser: Browser, testInfo: TestInfo, opts: { doc?: string } = {}): Promise<Session> {
  const { client, call, home } = await connect();
  const ctxA = await browser.newContext(testInfo.project.use);
  const ctxB = await browser.newContext(testInfo.project.use);
  const { url } = await call("open_canvas", opts.doc ? { doc: opts.doc } : {});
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
    home,
    url,
    ctxA,
    ana,
    bob,
    screen: first.screen as string,
    size: first.size as { w: number; h: number },
    phone: testInfo.project.name === "phone",
    close: async (o = {}) => {
      expect(errors).toEqual([]);
      await ctxA.close();
      await ctxB.close();
      if (!o.keepClient) await client.close();
    },
  };
}

type Rect = { x: number; y: number; w: number; h: number };
type Size = { w: number; h: number };

const button = (x: number, y: number, label: string): Json => ({ op: "add", type: "btn", x, y, w: 140, h: 44, props: { label } });

const read = (s: Session, args: Json = {}): Promise<Json> => s.call("read_canvas", { format: "elements", screen: s.screen, ...args });
const elementsOf = async (s: Session): Promise<Json[]> => (await read(s)).elements;
const find = async (s: Session, id: string): Promise<Json | undefined> => (await elementsOf(s)).find((e) => e.id === id);

/** The LLM adds elements with the base of a fresh read; one timeline entry with `summary`. */
async function llmAdd(s: Session, summary: string, ops: Json[]): Promise<Json[]> {
  const before = new Set((await elementsOf(s)).map((e) => e.id as string));
  const r = await read(s);
  const res = await s.call("edit_elements", { screen: s.screen, base: r.base, summary, ops });
  expect(res.rejected).toEqual([]);
  return (await elementsOf(s)).filter((e) => !before.has(e.id as string));
}

// ---- pointer (same pattern as m4) ----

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

async function toClient(page: Page, size: Size, x: number, y: number) {
  const box = await settledBox(page, ".board");
  const zoom = box.width / size.w;
  return { x: box.x + x * zoom, y: box.y + y * zoom, zoom };
}

async function tapAt(s: Session, page: Page, x: number, y: number): Promise<void> {
  const c = await toClient(page, s.size, x, y);
  const p = await pointer(s, page);
  await p.down(c.x, c.y);
  await p.up();
}

/** Centre of an element's rect. */
const centre = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** Select the element under `at`, then drag it by (dx, dy) canvas px. */
async function dragBy(s: Session, page: Page, at: { x: number; y: number }, dx: number, dy: number): Promise<void> {
  await tapAt(s, page, at.x, at.y);
  await expect(page.locator(".board .sel")).toBeVisible();
  const c = await toClient(page, s.size, at.x, at.y);
  const p = await pointer(s, page);
  await p.down(c.x, c.y);
  await p.moveTo(c.x + dx * c.zoom, c.y + dy * c.zoom);
  await p.up();
}

// ---- menu, timeline, undo ----

const menuBtn = (page: Page) => page.getByRole("button", { name: "Menu", exact: true });

async function menuGo(page: Page, item: string): Promise<void> {
  await menuBtn(page).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

const timelineBox = (s: Session, page: Page): Locator =>
  s.phone ? page.getByRole("dialog", { name: "Timeline", exact: true }) : page.locator('aside.panel.side[aria-label="Timeline"]');

async function openTimeline(s: Session, page: Page): Promise<Locator> {
  const box = timelineBox(s, page);
  if (!(await box.isVisible())) await menuGo(page, "Timeline");
  await expect(box).toBeVisible();
  return box;
}

async function closeTimeline(s: Session, page: Page): Promise<void> {
  const box = timelineBox(s, page);
  if (await box.isVisible()) await box.getByRole("button", { name: "Close", exact: true }).click();
  await expect(box).toBeHidden();
}

const rowOf = (box: Locator, summary: string | RegExp): Locator =>
  box.locator(".tl-row").filter({ has: box.page().locator(".tl-sum", { hasText: summary }) });
const summaries = (box: Locator): Promise<string[]> => box.locator(".tl-row .tl-sum").allTextContents();
const topbar = (page: Page) => page.locator("header.bar .history");
const previewBox = (page: Page) => page.getByRole("region", { name: "Preview", exact: true });

/** "Undo" of the top bar on the desktop, menu "Undo my last change" on the phone. */
async function undoSelf(s: Session, page: Page): Promise<void> {
  if (s.phone) {
    await menuGo(page, "Undo my last change");
    return;
  }
  const b = topbar(page).getByRole("button", { name: "Undo", exact: true });
  await expect(b).toBeEnabled();
  await b.click();
}

/** Top bar "Undo Claude" on the desktop, the timeline sheet button on the phone. */
async function undoClaude(s: Session, page: Page): Promise<void> {
  if (s.phone) {
    const box = await openTimeline(s, page);
    const b = box.getByRole("button", { name: /^Undo Claude's changes/ });
    await expect(b).toBeEnabled();
    await b.click();
    await closeTimeline(s, page);
    return;
  }
  const b = topbar(page).getByRole("button", { name: "Undo Claude", exact: true });
  await expect(b).toBeEnabled();
  await b.click();
}

/** The Redo button of the top bar (desktop) or of the timeline sheet (phone). */
async function redo(s: Session, page: Page): Promise<void> {
  if (s.phone) {
    const box = await openTimeline(s, page);
    const b = box.getByRole("button", { name: "Redo", exact: true });
    await expect(b).toBeEnabled();
    await b.click();
    await closeTimeline(s, page);
    return;
  }
  const b = topbar(page).getByRole("button", { name: "Redo", exact: true });
  await expect(b).toBeEnabled();
  await b.click();
}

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

/** Select an element on a page by tapping its centre, then wait for the edit controls. */
async function selectOn(s: Session, page: Page, el: Json): Promise<void> {
  const c = centre(el.rect as Rect);
  await tapAt(s, page, c.x, c.y);
  await expect(page.getByRole("textbox", { name: "Label" })).toBeVisible();
}

// ---- PNG / SVG helpers ----

interface Image {
  png: Buffer;
  meta: Json;
}

async function readPng(s: Session, args: Json = {}): Promise<Image> {
  const res = (await s.client.callTool({ name: "read_canvas", arguments: { format: "png", screen: s.screen, ...args } })) as {
    content: Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    isError?: boolean;
  };
  expect(res.isError ?? false, JSON.stringify(res.content).slice(0, 300)).toBe(false);
  const img = res.content.find((c) => c.type === "image");
  expect(img, "image content").toBeTruthy();
  expect(img!.mimeType).toBe("image/png");
  const text = res.content.find((c) => c.type === "text");
  return { png: Buffer.from(img!.data!, "base64"), meta: JSON.parse(text!.text!) as Json };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isPng = (b: Buffer): boolean => b.length > 24 && b.subarray(0, 8).equals(PNG_SIGNATURE);
const pngSize = (b: Buffer): Size => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20) });

function viewBoxOf(svg: string): Size & { x: number; y: number } {
  const m = /viewBox="([^"]+)"/.exec(svg);
  expect(m, "viewBox").toBeTruthy();
  const [x, y, w, h] = m![1]!.trim().split(/[\s,]+/).map(Number);
  return { x: x!, y: y!, w: w!, h: h! };
}

// ---- tests ----

test("1: undo is per author and per key: Ana's undo keeps Bob's later label; redo brings the move back", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const [el] = await llmAdd(s, "add Pay", [button(20, 120, "Pay")]);
    const id = el!.id as string;
    const r0 = el!.rect as Rect;

    // Ana moves it
    await dragBy(s, s.ana, centre(r0), 0, 60);
    await expect.poll(async () => (await find(s, id))!.rect.y).not.toBe(r0.y);
    const moved = (await find(s, id))!.rect as Rect;

    // Bob relabels the same element (his update closes Ana's entry)
    await selectOn(s, s.bob, (await find(s, id))!);
    const label = s.bob.getByRole("textbox", { name: "Label" });
    await label.fill("Bobs label");
    await label.press("Enter");
    await expect.poll(async () => (await find(s, id))!.props.label).toBe("Bobs label");
    await expect(art(s.ana)).toContainText("Bobs label");

    // Ana undoes: position back, Bob's label stays
    await undoSelf(s, s.ana);
    await expect.poll(async () => (await find(s, id))!.rect.y).toBe(r0.y);
    const undone = (await find(s, id))!;
    expect(undone.rect.x).toBe(r0.x);
    expect(undone.props.label).toBe("Bobs label");

    // the history shows both authors; Redo brings the move back
    const entries = (await s.call("timeline")).entries as Json[];
    expect(entries.map((e) => e.author.name)).toEqual(expect.arrayContaining(["Ana", "Bob", "cw-e2e"]));
    if (s.phone) {
      await redo(s, s.ana);
    } else {
      // the history refresh after the undo enables Redo; a key press before that is ignored while the app is busy
      await expect(topbar(s.ana).getByRole("button", { name: "Redo", exact: true })).toBeEnabled();
      await s.ana.keyboard.press("Control+Shift+Z");
    }
    await expect.poll(async () => (await find(s, id))!.rect.y).toBe(moved.y);
    expect((await find(s, id))!.props.label).toBe("Bobs label");
  } finally {
    await s.close();
  }
});

test("2: LLM adds two elements; Undo Claude removes the last one; the timeline lists both entries", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const [first] = await llmAdd(s, "add First", [button(20, 120, "First")]);
    const [second] = await llmAdd(s, "add Second", [button(20, 200, "Second")]);
    expect(await elementsOf(s)).toHaveLength(2);

    const box = await openTimeline(s, s.ana);
    await expect(rowOf(box, "add First")).toBeVisible();
    await expect(rowOf(box, "add Second")).toBeVisible();
    await expect(rowOf(box, "add Second")).toContainText("cw-e2e");
    await expect(box.getByRole("button", { name: /^Undo Claude's changes/ })).toContainText("(2)");

    // the LLM's author id is llm:<client name>
    const tl = await s.call("timeline");
    const llm = (tl.entries as Json[]).filter((e) => e.author.kind === "llm");
    expect(llm.map((e) => e.summary)).toEqual(expect.arrayContaining(["add First", "add Second"]));
    expect(llm[0]!.author.id).toBe("llm:cw-e2e");

    if (s.phone) {
      await box.getByRole("button", { name: /^Undo Claude's changes/ }).click();
    } else {
      await undoClaude(s, s.ana);
    }
    await expect.poll(async () => (await elementsOf(s)).map((e) => e.id)).toEqual([first!.id]);
    expect(await find(s, second!.id as string)).toBeUndefined();
    await expect(art(s.bob)).not.toContainText("Second");
    await expect(art(s.bob)).toContainText("First");
    await expect(rowOf(box, "Undo: add Second")).toBeVisible();
    await expect(box.getByRole("button", { name: /^Undo Claude's changes/ })).toContainText("(1)");
  } finally {
    await s.close();
  }
});

test("3: LLM undo after Ana moved its element becomes a suggestion; Apply works", async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const s = await session(browser, testInfo);
  try {
    const [el] = await llmAdd(s, "add Pay", [button(20, 120, "Pay")]);
    const id = el!.id as string;
    await dragBy(s, s.ana, centre(el!.rect as Rect), 0, 60);
    await expect.poll(async () => (await find(s, id))!.rect.y).not.toBe(120);
    const movedY = (await find(s, id))!.rect.y as number;

    const res = await s.call("undo", {});
    expect(res.suggestion, JSON.stringify(res)).toBeTruthy();
    expect(res.undone).toBeNull();
    // nothing changed on the canvas yet
    expect((await find(s, id))!.rect.y).toBe(movedY);

    // deselect: on the phone the edit sheet of the element would cover the card
    await s.ana.keyboard.press("Escape");
    await expect(s.ana.locator(".board .sel")).toHaveCount(0);
    const card = s.ana.getByRole("complementary", { name: "Suggestion" });
    await expect(card).toBeVisible();
    await expect(card).toContainText("Undo");
    await card.getByRole("button", { name: "Apply" }).click();
    // the inverse of "add" removes the element again
    await expect.poll(async () => (await find(s, id)) === undefined).toBe(true);
    await expect(card).toHaveCount(0);
  } finally {
    await s.close();
  }
});

test("4: checkpoint, delete, preview (read-only), Restore this point brings the same ids back", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const s = await session(browser, testInfo);
  try {
    const added = await llmAdd(s, "add two", [button(20, 120, "One"), button(20, 200, "Two")]);
    const ids = added.map((e) => e.id as string).sort();
    expect(ids).toHaveLength(2);

    let box = await openTimeline(s, s.ana);
    await box.getByRole("button", { name: "+ Checkpoint", exact: true }).click();
    const cp = rowOf(box, /^Checkpoint \d\d:\d\d$/);
    await expect(cp).toHaveCount(1);
    await expect(rowOf(box, "Start")).toBeVisible();
    await closeTimeline(s, s.ana);

    // Ana deletes both
    for (const e of added) {
      const now = (await find(s, e.id as string))!;
      await selectOn(s, s.ana, now);
      await s.ana.getByRole("button", { name: "Delete", exact: true }).click();
      await expect.poll(async () => (await find(s, e.id as string)) === undefined).toBe(true);
    }
    expect(await elementsOf(s)).toEqual([]);

    // preview of the checkpoint: read-only
    box = await openTimeline(s, s.ana);
    await cp.click();
    const prev = previewBox(s.ana);
    await expect(prev).toBeVisible();
    await expect(prev).toContainText("Preview only");
    await expect(prev.getByRole("button", { name: "Restore this point", exact: true })).toBeEnabled();
    await expect(prev.getByTestId("preview-art")).toContainText("One");
    await expect(prev.getByTestId("preview-art")).toContainText("Two");
    expect(await elementsOf(s)).toEqual([]);
    await s.ana.screenshot({ path: `${SHOTS}/m5-${s.phone ? "phone-timeline-preview" : "desktop-timeline"}.png` });

    // Esc leaves the preview (desktop), tapping the row again too
    await cp.click();
    await expect(prev).toHaveCount(0);
    await cp.click();
    await expect(prev).toBeVisible();

    await prev.getByRole("button", { name: "Restore this point", exact: true }).click();
    await expect.poll(async () => (await elementsOf(s)).map((e) => e.id as string).sort()).toEqual(ids);
    expect((await elementsOf(s)).map((e) => e.props.label).sort()).toEqual(["One", "Two"]);
    await expect(prev).toHaveCount(0);
    await expect(art(s.bob)).toContainText("One");
    // the restore is a timeline entry of its own
    await expect(rowOf(box, /^Restore/).first()).toBeVisible();
  } finally {
    await s.close();
  }
});

test("5: read_canvas png/svg (crop), export writes three formats, desktop/phone Export downloads a file", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const s = await session(browser, testInfo);
  try {
    const [el] = await llmAdd(s, "add Pay", [button(20, 120, "Pay")]);

    // png: image content + a text block
    const full = await readPng(s);
    expect(isPng(full.png)).toBe(true);
    const fullSize = pngSize(full.png);
    expect(fullSize.w).toBeGreaterThan(0);
    expect(full.meta.screen).toBe(s.screen);
    expect(full.meta.size).toEqual(fullSize);
    expect(typeof full.meta.base).toBe("number");

    // svg with scope selection: the viewBox is cropped to the selected element
    const fullSvg = JSON.parse(
      ((await s.client.callTool({ name: "read_canvas", arguments: { format: "svg", screen: s.screen } })) as any).content[0].text,
    ).svg as string;
    expect(fullSvg).toContain("<svg");
    const fullBox = viewBoxOf(fullSvg);
    await selectOn(s, s.ana, el!);
    await expect
      .poll(async () => (await s.call("get_context")).online.find((u: Json) => u.name === "Ana")?.selection ?? [])
      .toContain(el!.id);
    const cropped = await s.call("read_canvas", { format: "svg", screen: s.screen, scope: "selection" });
    const cropBox = viewBoxOf(cropped.svg as string);
    expect(cropBox.w).toBeLessThan(fullBox.w);
    expect(cropBox.h).toBeLessThan(fullBox.h);
    expect(cropBox.w).toBeGreaterThanOrEqual(140);
    const cropPng = await readPng(s, { scope: "selection" });
    expect(isPng(cropPng.png)).toBe(true);
    expect(pngSize(cropPng.png).w).toBeLessThan(fullSize.w);
    expect(pngSize(cropPng.png).h).toBeLessThan(fullSize.h);
    expect(cropPng.meta.crop).toBeTruthy();

    // export: three formats to a temp dir
    // export only writes inside the cw cwd or <CW_HOME>/exports
    mkdirSync(join(s.home, "exports"), { recursive: true });
    const dir = mkdtempSync(join(s.home, "exports", "cw-export-"));
    const wf = (await s.call("read_canvas", { format: "wf", screen: s.screen })).text as string;
    for (const format of ["wf", "svg", "png"] as const) {
      const res = await s.call("export", { format, screen: s.screen, path: dir });
      expect(res.paths).toHaveLength(1);
      const file = res.paths[0] as string;
      expect(file.endsWith(`.${format}`)).toBe(true);
      expect(existsSync(file)).toBe(true);
      const data = readFileSync(file);
      if (format === "png") expect(isPng(data)).toBe(true);
      else if (format === "svg") expect(data.toString("utf8")).toContain("<svg");
      else expect(data.toString("utf8").trimEnd()).toBe(wf.trimEnd());
    }
    expect(readdirSync(dir).sort()).toHaveLength(3);

    // the menu's Export downloads the current screen
    for (const [label, ext] of [
      ["PNG", "png"],
      [".wf", "wf"],
      ["SVG", "svg"],
    ] as const) {
      await menuGo(s.ana, "Export");
      const dlg = s.ana.getByRole("dialog", { name: "Export", exact: true });
      await expect(dlg).toBeVisible();
      await dlg.getByRole("radio", { name: label, exact: true }).click();
      const [download] = await Promise.all([s.ana.waitForEvent("download"), dlg.getByRole("link", { name: "Download", exact: true }).click()]);
      expect(download.suggestedFilename()).toMatch(new RegExp(`\\.${ext}$`));
      const path = await download.path();
      const data = readFileSync(path);
      if (ext === "png") expect(isPng(data)).toBe(true);
      else if (ext === "svg") expect(data.toString("utf8")).toContain("<svg");
      else expect(data.toString("utf8")).toContain("Pay");
      await expect(dlg).toBeHidden();
    }
  } finally {
    await s.close();
  }
});

test("6: restart: a new cw process on the same CW_HOME restores canvas, timeline, undo, stale base and the mirror", async ({ browser }, testInfo) => {
  test.setTimeout(150_000);
  const s = await session(browser, testInfo, { doc: "restart" });
  let second: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    const [one] = await llmAdd(s, "add One", [button(20, 120, "One")]);
    const oneId = one!.id as string;
    const staleBase = (await read(s)).base as number; // before Ana's edit

    // Ana moves One
    await dragBy(s, s.ana, centre(one!.rect as Rect), 0, 60);
    await expect.poll(async () => (await find(s, oneId))!.rect.y).not.toBe(120);
    const [two] = await llmAdd(s, "add Two", [button(20, 300, "Two")]);
    const twoId = two!.id as string;

    const before = await read(s, { format: "wf" });
    const beforeTimeline = (await s.call("timeline")).entries as Json[];
    expect(beforeTimeline.length).toBeGreaterThanOrEqual(3);
    const screenName = ((await s.call("get_context")).screens as Json[])[0]!.name as string;

    // the first process goes away (stdin end: flush, close the DB)
    await s.close({ keepClient: true });
    await s.client.close();

    // second process, same data dir
    second = await connect({ home: s.home });
    const call2 = second.call;
    const { url } = await call2("open_canvas", { doc: "restart" });
    const after = await call2("read_canvas", { format: "wf", screen: s.screen });
    expect(after.elements).toEqual(before.elements);
    expect(after.text).toBe(before.text);
    expect(after.base).toBe(before.base);

    // a browser shows the elements again
    const ctx = await browser.newContext(testInfo.project.use);
    const page = await ctx.newPage();
    await page.goto(url);
    await fillPrompt(page, "Ana");
    await expect(art(page)).toContainText("One");
    await expect(art(page)).toContainText("Two");
    await expect(chip(page)).toHaveText(/synced/i);

    // the timeline still lists the entries
    const after2 = (await call2("timeline")).entries as Json[];
    expect(after2.map((e) => e.summary)).toEqual(expect.arrayContaining(["add One", "add Two"]));
    expect(after2.length).toBeGreaterThanOrEqual(beforeTimeline.length);
    const s2 = { ...s, call: call2, ana: page, client: second.client } as Session;
    const box = await openTimeline(s2, page);
    await expect(rowOf(box, "add One")).toBeVisible();
    await expect(rowOf(box, "add Two")).toBeVisible();
    await closeTimeline(s2, page);

    // an old base still rejects an op on the element Ana moved before the restart
    const stale = await call2("edit_elements", {
      screen: s.screen,
      base: staleBase,
      summary: "stale move",
      ops: [{ op: "update", id: oneId, set: { x: 8, y: 8 } }],
    });
    expect(stale.rejected).toHaveLength(1);
    expect(stale.rejected[0].id).toBe(oneId);
    expect(((await call2("read_canvas", { format: "elements", screen: s.screen })).elements as Json[]).find((e) => e.id === oneId)!.rect.x).toBe(20);

    // Undo Claude works from storage: "add Two" goes, One (moved by Ana) stays
    await undoClaude(s2, page);
    await expect
      .poll(async () => ((await call2("read_canvas", { format: "elements", screen: s.screen })).elements as Json[]).map((e) => e.id))
      .toEqual([oneId]);
    expect(((await call2("read_canvas", { format: "elements", screen: s.screen })).elements as Json[]).some((e) => e.id === twoId)).toBe(false);
    await expect(art(page)).not.toContainText("Two");

    // the mirror file exists and follows the model
    const dir = join(s.home, "mirrors", "restart");
    await expect.poll(() => existsSync(dir) && readdirSync(dir).some((f) => f.endsWith(".wf"))).toBe(true);
    const file = readdirSync(dir).filter((f) => f.endsWith(".wf") && !f.includes("/"))[0]!;
    expect(file.startsWith(screenName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, ""))).toBe(true);
    const latest = (await call2("read_canvas", { format: "wf", screen: s.screen })).text as string;
    await expect.poll(() => readFileSync(join(dir, file), "utf8").trimEnd()).toBe(latest.trimEnd());
    await ctx.close();
  } finally {
    await (second?.client.close() ?? Promise.resolve());
  }
});

test("7: phone: menu Timeline and Undo my last change work by touch; the sheet has 44 px targets", async ({ browser }, testInfo) => {
  test.skip(testInfo.project.name !== "phone", "phone layout only");
  test.setTimeout(120_000);
  const s = await session(browser, testInfo);
  try {
    const [el] = await llmAdd(s, "add Pay", [button(20, 120, "Pay")]);
    const id = el!.id as string;
    const bad: string[] = [];
    const page = s.ana;

    // the phone menu: Timeline, Undo my last change and Export are live
    await menuBtn(page).click();
    const menu = page.getByRole("menu", { name: "Menu" });
    await expect(menu).toBeVisible();
    for (const name of ["All screens", "Variants", "Parts", "View .wf", "Timeline", "Undo my last change", "Export", "Share public link"]) {
      await expect(menu.getByRole("menuitem", { name, exact: true })).toBeEnabled();
    }
    await expect(menu.getByRole("menuitem")).toHaveCount(8);
    bad.push(...(await small(menu, "menu")));
    await page.screenshot({ path: `${SHOTS}/m5-phone-menu.png` });
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    // touch drag, then Undo my last change from the menu
    await dragBy(s, page, centre(el!.rect as Rect), 0, 60);
    await expect.poll(async () => (await find(s, id))!.rect.y).not.toBe(120);
    await menuGo(page, "Undo my last change");
    await expect.poll(async () => (await find(s, id))!.rect.y).toBe(120);

    // the timeline sheet
    const box = await openTimeline(s, page);
    await expect(box).toHaveClass(/sheet/);
    await expect(rowOf(box, "add Pay")).toBeVisible();
    await expect(rowOf(box, /^Undo: /)).toBeVisible();
    await expect(box.getByRole("group", { name: "Filter by author" }).getByRole("button")).toHaveCount(3); // All, Ana, Claude
    bad.push(...(await small(box, "timeline")));
    await page.screenshot({ path: `${SHOTS}/m5-phone-timeline.png` });

    // tapping an entry previews it inside the sheet, tapping again leaves
    const row = rowOf(box, "add Pay");
    await row.click();
    await expect(previewBox(page)).toBeVisible();
    await expect(previewBox(page).getByTestId("preview-art")).toContainText("Pay");
    bad.push(...(await small(box, "timeline preview")));
    await row.click();
    await expect(previewBox(page)).toHaveCount(0);

    await closeTimeline(s, page);
    expect(bad).toEqual([]);
  } finally {
    await s.close();
  }
});
