import { mkdirSync } from "node:fs";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Browser, Locator, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { art, chip, connect, fillPrompt, type Call, type Json } from "./helpers";

const SHOTS = "/tmp/cw-shots";

interface Session {
  client: Client;
  call: Call;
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
    ana,
    bob,
    screen: first.screen as string,
    size: first.size as { w: number; h: number },
    phone: testInfo.project.name === "phone",
    shot: async (page, name) => {
      await page.screenshot({ path: `${SHOTS}/m3-${testInfo.project.name}-${name}.png` });
    },
    close: async () => {
      expect(errors).toEqual([]);
      await ctxA.close();
      await ctxB.close();
      await client.close();
    },
  };
}

const elements = async (s: Session): Promise<Json[]> => (await s.call("read_canvas", { format: "elements", screen: s.screen })).elements;

/** The LLM adds elements, with the base of a fresh read. */
async function llmAdd(s: Session, ops: Json[]): Promise<Json[]> {
  const read = await s.call("read_canvas", { format: "elements", screen: s.screen });
  const res = await s.call("edit_elements", { screen: s.screen, base: read.base, summary: "add", ops });
  expect(res.rejected).toEqual([]);
  return elements(s);
}

const button = (x: number, y: number, label: string): Json => ({ op: "add", type: "btn", x, y, w: 140, h: 44, props: { label } });

/** Start `wait_for_comments`; the caller awaits the result after the human acted. */
const listen = (s: Session, args: Json = {}): Promise<Json> => s.call("wait_for_comments", { timeout_s: 20, ...args });

/** Move the session cursor to "now" so later waits only see what happens next. */
async function baseline(s: Session): Promise<void> {
  const r = await s.call("wait_for_comments", { timeout_s: 1 });
  expect(r.events).toEqual([]);
}

// ---- pointer (same pattern as m2) ----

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

type Rect = { x: number; y: number; w: number; h: number };

/** Client coordinates of a canvas point, from the live board box. */
async function toClient(s: Session, page: Page, x: number, y: number) {
  const box = await settledBox(page, ".board");
  const zoom = box.width / s.size.w;
  return { x: box.x + x * zoom, y: box.y + y * zoom, zoom };
}

const nav = (page: Page) => page.getByRole("navigation", { name: "Tools" });

/** Comment mode, then drag a region (mouse or touch). Leaves the form open. */
async function markRegion(s: Session, page: Page, r: Rect): Promise<void> {
  await nav(page).getByRole("button", { name: "Comment", exact: true }).click();
  await expect(page.locator(".hint-chip")).toHaveText("Drag to mark an area");
  const a = await toClient(s, page, r.x, r.y);
  const b = await toClient(s, page, r.x + r.w, r.y + r.h);
  const p = await pointer(s, page);
  await p.down(a.x, a.y);
  await p.moveTo(b.x, b.y);
  await p.up();
  await expect(page.getByRole("dialog", { name: "New comment" })).toBeVisible();
}

/** Fill and post the open form. */
async function post(page: Page, text: string, forTeam = false): Promise<void> {
  const form = page.getByRole("dialog", { name: "New comment" });
  await expect(form.getByRole("heading")).toHaveText("New comment for Claude");
  if (forTeam) await form.getByRole("button", { name: "For team", exact: true }).click();
  await form.getByRole("textbox", { name: "Comment" }).fill(text);
  await form.getByRole("button", { name: "Post", exact: true }).click();
  await expect(form).toBeHidden();
}

async function comment(s: Session, page: Page, r: Rect, text: string): Promise<void> {
  await markRegion(s, page, r);
  await post(page, text);
}

const threadsBox = (s: Session, page: Page): Locator =>
  s.phone ? page.getByRole("dialog", { name: "Threads" }) : page.getByRole("complementary", { name: "Threads" });

/** Open the threads panel on its list view. */
async function showList(s: Session, page: Page): Promise<Locator> {
  const box = threadsBox(s, page);
  if (!(await box.isVisible())) await nav(page).getByRole("button", { name: "Threads", exact: true }).click();
  await expect(box).toBeVisible();
  const back = box.getByRole("button", { name: "Back to threads" });
  if (await back.isVisible()) await back.click();
  await expect(box.getByRole("heading", { name: "Threads" })).toBeVisible();
  return box;
}

/** The phone sheet sits over the toolbar: close it by the backdrop. Desktop keeps the panel. */
async function closeSheet(s: Session, page: Page): Promise<void> {
  if (!s.phone) return;
  await page.locator(".backdrop").click({ position: { x: 5, y: 5 } });
  await expect(threadsBox(s, page)).toBeHidden();
}

const pin = (page: Page, n: number) => page.locator(`.pin[aria-label^="Comment ${n},"]`);
const status = (box: Locator, name: string) => box.getByRole("group", { name: "Status" }).getByRole("button", { name, exact: true });

// ---- tests ----

test("1+5: Ana comments on an element, Bob sees pin and thread, the LLM hears it, reload keeps it", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const [el] = await llmAdd(s, [button(20, 120, "Pay")]);
    await expect(art(s.ana)).toContainText("Pay");
    const waiting = listen(s);
    await markRegion(s, s.ana, { x: 10, y: 110, w: 170, h: 70 });
    await expect(s.ana.locator(".draft")).toBeVisible();
    await s.shot(s.ana, "form");
    await post(s.ana, "Make this button bigger");

    const r = await waiting;
    expect(r.events).toHaveLength(1);
    expect(r.events[0].kind).toBe("new");
    const c = r.events[0].comment;
    expect(c.body).toBe("Make this button bigger");
    expect(c.n).toBe(1);
    expect(c.status).toBe("open");
    expect(c.assignee).toBe("llm");
    expect(c.elementIds).toEqual([el!.id]);
    expect(c.region.w).toBeGreaterThan(0);

    // Ana's panel opened on the new thread
    const abox = threadsBox(s, s.ana);
    await expect(abox).toContainText("Thread 1");
    await expect(abox).toContainText("Make this button bigger");
    await expect(pin(s.ana, 1)).toBeVisible();
    await s.shot(s.ana, "thread-ana");

    // Bob: pin and thread in the list
    await expect(pin(s.bob, 1)).toBeVisible();
    const bbox = await showList(s, s.bob);
    await expect(bbox.locator(".trow")).toHaveText([/1 - Make this button bigger/]);
    await s.shot(s.bob, "thread-bob");

    // reload keeps the thread
    await s.ana.reload();
    await expect(art(s.ana)).toBeVisible();
    await expect(pin(s.ana, 1)).toBeVisible();
    const again = await showList(s, s.ana);
    await expect(again.locator(".trow")).toHaveText([/1 - Make this button bigger/]);
  } finally {
    await s.close();
  }
});

test("2: banner shows with an open comment and no wait, hides while a wait is pending", async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const s = await session(browser, testInfo);
  try {
    await llmAdd(s, [button(20, 120, "Pay")]);
    await comment(s, s.ana, { x: 10, y: 110, w: 170, h: 70 }, "Banner please");
    for (const p of [s.ana, s.bob]) await expect(p.locator(".banner")).toContainText("Claude isn't listening");
    await s.shot(s.bob, "banner");

    const first = await s.call("wait_for_comments", { timeout_s: 1 });
    expect(first.events).toHaveLength(1);
    const pending = s.call("wait_for_comments", { since: first.cursor, timeout_s: 4 });
    for (const p of [s.ana, s.bob]) await expect(p.locator(".banner")).toBeHidden();
    const done = await pending;
    expect(done.events).toEqual([]);
    expect(done.hint).toContain("wait_for_comments");
    // after the 10 s grace Claude is not listening any more
    for (const p of [s.ana, s.bob]) await expect(p.locator(".banner")).toBeVisible({ timeout: 25_000 });
  } finally {
    await s.close();
  }
});

test("3+4: working, edit with comment_id, resolved hides the thread, a human reply reopens it", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const [el] = await llmAdd(s, [button(20, 120, "Pay")]);
    await baseline(s);
    const waiting = listen(s);
    await comment(s, s.ana, { x: 10, y: 110, w: 170, h: 70 }, "Rename it");
    const id = (await waiting).events[0].comment.id as string;

    // working: both pages
    await s.call("set_comment_status", { comment_id: id, status: "working" });
    for (const p of [s.ana, s.bob]) {
      await expect(pin(p, 1)).toHaveAttribute("aria-label", /working/);
      await expect(pin(p, 1)).toHaveAttribute("style", /#c2410c/i);
    }
    await expect(status(threadsBox(s, s.ana), "Working")).toHaveAttribute("aria-pressed", "true");
    await s.shot(s.bob, "working");

    // the edit that answers it
    const read = await s.call("read_canvas", { format: "elements", screen: s.screen });
    const edit = await s.call("edit_elements", {
      screen: s.screen,
      base: read.base,
      summary: "rename",
      comment_id: id,
      ops: [{ op: "update", id: el!.id, set: { props: { label: "Pay now" } } }],
    });
    expect(edit.rejected).toEqual([]);
    for (const p of [s.ana, s.bob]) await expect(art(p)).toContainText("Pay now");

    // resolved
    await s.call("reply_comment", { comment_id: id, body: "Renamed to Pay now", status: "resolved" });
    await expect(threadsBox(s, s.ana)).toContainText("Claude: Renamed to Pay now");
    await expect(status(threadsBox(s, s.ana), "Resolved")).toHaveAttribute("aria-pressed", "true");
    await expect(pin(s.bob, 1)).toHaveCount(0);
    const list = await showList(s, s.bob);
    await expect(list.locator(".trow")).toHaveCount(0);
    await expect(list).toContainText("Show resolved (1)");
    await list.getByLabel(/Show resolved/).check();
    await expect(list.locator(".trow")).toHaveText([/1 - Rename it/]);
    await expect(pin(s.bob, 1)).toBeVisible();
    await s.shot(s.bob, "resolved");

    // Ana answers on the resolved thread: it reopens
    const heard = listen(s);
    const abox = threadsBox(s, s.ana);
    await abox.getByRole("textbox", { name: "Reply" }).fill("Also make it blue");
    await abox.getByRole("textbox", { name: "Reply" }).press("Enter");
    await expect(abox).toContainText("Ana: Also make it blue");
    await expect(status(abox, "Open")).toHaveAttribute("aria-pressed", "true");
    const r = await heard;
    expect(["reopened", "reply"]).toContain(r.events[0].kind);
    expect(r.events[0].comment.status).toBe("open");
    expect(r.events[0].comment.replies.at(-1).body).toBe("Also make it blue");
    const open = await s.call("list_comments", {});
    expect(open).toHaveLength(1);
    expect(open[0].status).toBe("open");
  } finally {
    await s.close();
  }
});

test("6: an area with no element works, a deleted anchor shows Orphaned and the thread still works", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const [el] = await llmAdd(s, [button(20, 120, "Anchor")]);
    await comment(s, s.ana, { x: 10, y: 110, w: 170, h: 70 }, "A comment");
    await closeSheet(s, s.ana);
    await comment(s, s.ana, { x: 20, y: 400, w: 100, h: 60 }, "B comment");
    await closeSheet(s, s.ana);

    const threads = await s.call("list_comments", {});
    const a = threads.find((t: Json) => t.body === "A comment");
    const b = threads.find((t: Json) => t.body === "B comment");
    expect(a.elementIds).toEqual([el!.id]);
    expect(b.elementIds).toEqual([]);
    expect(b.orphaned).toBe(false);
    await expect(pin(s.ana, 2)).toBeVisible();

    // delete the anchored element
    const read = await s.call("read_canvas", { format: "elements", screen: s.screen });
    await s.call("edit_elements", { screen: s.screen, base: read.base, summary: "remove", ops: [{ op: "delete", id: el!.id }] });
    await expect(pin(s.ana, 1)).toHaveClass(/orphan/);
    const list = await showList(s, s.ana);
    await list.locator(".trow", { hasText: "1 - A comment" }).click();
    await expect(list).toContainText("Orphaned: the marked elements were deleted");
    await s.shot(s.ana, "orphaned");
    await list.getByRole("textbox", { name: "Reply" }).fill("still works");
    await list.getByRole("textbox", { name: "Reply" }).press("Enter");
    await expect(list).toContainText("Ana: still works");
    const after = await s.call("list_comments", {});
    const a2 = after.find((t: Json) => t.id === a.id);
    expect(a2.orphaned).toBe(true);
    expect(a2.replies.at(-1).body).toBe("still works");
    expect(after.find((t: Json) => t.id === b.id).orphaned).toBe(false);
  } finally {
    await s.close();
  }
});

test("7: suggestions: ghost, apply, dismiss, stale and .wf text", async ({ browser }, testInfo) => {
  test.setTimeout(90_000);
  const s = await session(browser, testInfo);
  try {
    const [e1, e2, e3, e4] = await llmAdd(s, [
      button(20, 120, "One"),
      button(20, 200, "Two"),
      button(20, 280, "Three"),
      button(20, 360, "Zebra"),
    ]);
    await baseline(s);
    const card = (p: Page) => p.getByRole("complementary", { name: "Suggestion" });
    const baseOf = async () => (await s.call("read_canvas", { format: "elements", screen: s.screen })).base as number;
    const suggest = async (id: string, x: number, summary: string) => {
      const r = await s.call("suggest", {
        screen: s.screen,
        base: await baseOf(),
        summary,
        ops: [{ op: "update", id, set: { x } }],
      });
      expect(r.ok).toBe(true);
      expect(r.ops_count).toBe(1);
      return r.suggestion_id as string;
    };
    const rectOf = async (id: string) => (await elements(s)).find((e) => e.id === id)!.rect as Rect;

    // 1: pending card, no change until applied, ghost, apply
    const s1 = await suggest(e1!.id, 150, "Move One right");
    expect((await rectOf(e1!.id)).x).toBe(20);
    for (const p of [s.ana, s.bob]) await expect(card(p)).toContainText("Move One right");
    const ana = card(s.ana);
    await expect(s.ana.locator(".ghost-art")).toHaveCount(0);
    await ana.getByRole("button", { name: "Show change" }).click();
    await expect(s.ana.locator(".ghost-art")).toBeVisible();
    await expect(s.ana.locator(".gmark.changed").first()).toBeVisible();
    await s.shot(s.ana, "ghost");
    await ana.getByRole("button", { name: "Apply" }).click();
    await expect.poll(async () => (await rectOf(e1!.id)).x).toBe(150);
    await expect(s.ana.locator(".ghost-art")).toHaveCount(0);
    await expect(card(s.bob)).toHaveCount(0);
    expect((await s.call("list_suggestions", { status: "applied" })).map((x: Json) => x.id)).toEqual([s1]);

    const r1 = await s.call("wait_for_comments", { timeout_s: 5 });
    expect(r1.events.map((e: Json) => [e.kind, e.suggestion.id])).toEqual([["suggestion_applied", s1]]);

    // 2: dismiss
    const heard2 = listen(s);
    const s2 = await suggest(e2!.id, 150, "Move Two right");
    await expect(card(s.ana)).toContainText("Move Two right");
    await card(s.ana).getByRole("button", { name: "Dismiss" }).click();
    const r2 = await heard2;
    const kinds2 = r2.events.map((e: Json) => e.kind);
    expect(kinds2).toContain("suggestion_dismissed");
    expect(r2.events.find((e: Json) => e.kind === "suggestion_dismissed").suggestion.id).toBe(s2);
    expect((await rectOf(e2!.id)).x).toBe(20);
    await expect(card(s.ana)).toHaveCount(0);

    // 3: Ana moves the target: stale
    const s3 = await suggest(e3!.id, 150, "Move Three right");
    await expect(card(s.ana)).toContainText("Move Three right");
    const heard3 = listen(s);
    const c = await toClient(s, s.ana, 20 + 70, 280 + 22);
    const p = await pointer(s, s.ana);
    await p.down(c.x, c.y);
    await p.up();
    await expect.poll(async () => (await s.call("get_context")).online.find((u: Json) => u.name === "Ana")?.selection ?? []).toContain(e3!.id);
    await p.down(c.x, c.y);
    await p.moveTo(c.x, c.y + 20 * c.zoom);
    await p.up();
    await expect.poll(async () => (await rectOf(e3!.id)).y).not.toBe(280);
    const r3 = await heard3;
    const stale = r3.events.find((e: Json) => e.kind === "suggestion_stale");
    expect(stale.suggestion.id).toBe(s3);
    await expect(card(s.ana)).toContainText("Stale");
    await expect(card(s.ana)).toContainText("The elements changed since. Ask Claude again.");
    // the phone edit sheet covers the card: deselect first
    await s.ana.keyboard.press("Escape");
    await s.shot(s.ana, "stale");
    await card(s.ana).getByRole("button", { name: "OK" }).click();
    await expect(card(s.ana)).toHaveCount(0);

    // 4: .wf text suggestion
    const read = await s.call("read_canvas", { format: "wf", screen: s.screen });
    expect(read.text).toContain("Zebra");
    const t = await s.call("suggest", {
      screen: s.screen,
      base: read.base,
      summary: "Rename Zebra",
      text: (read.text as string).replace("Zebra", "Zebra Crossing"),
    });
    expect(t.ok).toBe(true);
    expect(t.ops_count).toBeGreaterThan(0);
    expect((await elements(s)).find((e) => e.id === e4!.id)!.props.label).toBe("Zebra");
    await expect(card(s.ana)).toContainText("Rename Zebra");
    await card(s.ana).getByRole("button", { name: "Apply" }).click();
    await expect.poll(async () => (await elements(s)).find((e) => e.id === e4!.id)!.props.label).toBe("Zebra Crossing");
    await expect(art(s.bob)).toContainText("Zebra Crossing");
  } finally {
    await s.close();
  }
});

test("8: comment sheet, thread sheet and tap targets", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    await llmAdd(s, [button(20, 120, "Pay")]);
    await markRegion(s, s.ana, { x: 10, y: 110, w: 170, h: 70 });
    const form = s.ana.getByRole("dialog", { name: "New comment" });
    await s.shot(s.ana, "comment-form");
    if (s.phone) await expect(form).toHaveClass(/sheet/);
    else await expect(form).toHaveClass(/popover/);
    const small = async (page: Page, root: Locator, what: string): Promise<string[]> => {
      const out: string[] = [];
      const items = root.locator("button:visible, [role=button]:visible, textarea:visible, input:visible:not([type=checkbox]), label.check:visible");
      for (let i = 0; i < (await items.count()); i++) {
        const b = await items.nth(i).boundingBox();
        if (!b) continue;
        if (b.width < 43.5 || b.height < 43.5) {
          const it = items.nth(i);
          const txt = ((await it.getAttribute("aria-label")) ?? (await it.innerText().catch(() => "")) ?? "").trim().slice(0, 30);
          out.push(`${what}: "${txt}" ${Math.round(b.width)}x${Math.round(b.height)}`);
        }
      }
      return out;
    };
    const bad: string[] = [];
    bad.push(...(await small(s.ana, form, "form")));
    await post(s.ana, "Touch comment");

    const box = threadsBox(s, s.ana);
    await expect(box).toContainText("Thread 1");
    await s.shot(s.ana, "thread-sheet");
    bad.push(...(await small(s.ana, box, "thread")));
    await box.getByRole("button", { name: "Back to threads" }).click();
    bad.push(...(await small(s.ana, box, "list")));
    await s.shot(s.ana, "thread-list");
    expect(bad).toEqual([]);

    // pins are 44 px hit areas
    await closeSheet(s, s.ana);
    const pb = await settledBox(s.ana, '.pin[aria-label^="Comment 1,"]');
    expect(pb!.width).toBeGreaterThanOrEqual(44);
    expect(pb!.height).toBeGreaterThanOrEqual(44);
    // a tap or click on the pin opens its thread
    const c = await settledBox(s.ana, '.pin[aria-label^="Comment 1,"]');
    const ptr = await pointer(s, s.ana);
    await ptr.down(c!.x + c!.width / 2, c!.y + c!.height / 2);
    await ptr.up();
    await expect(threadsBox(s, s.ana)).toContainText("Thread 1");
    // reply by keyboard field on both layouts
    const reply = threadsBox(s, s.ana).getByRole("textbox", { name: "Reply" });
    await reply.fill("Thanks");
    await threadsBox(s, s.ana).getByRole("button", { name: "Send" }).click();
    await expect(threadsBox(s, s.ana)).toContainText("Ana: Thanks");
    await s.shot(s.ana, "thread-reply");
  } finally {
    await s.close();
  }
});
