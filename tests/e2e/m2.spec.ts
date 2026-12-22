import { mkdirSync } from "node:fs";
import type { Browser, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { art, chip, connect, fillPrompt, openAs, type Call, type Json } from "./helpers";

const SHOTS = "/tmp/cw-shots";

interface Session {
  call: Call;
  ana: Page;
  bob: Page;
  anaId: string;
  screen: string;
  phone: boolean;
  shot: (page: Page, name: string) => Promise<void>;
  /** round 2 screenshots: /tmp/cw-shots/r2-<project>-<name>.png */
  shot2: (page: Page, name: string) => Promise<void>;
  close: () => Promise<void>;
}

/** One MCP client + two people (Ana, Bob) in two browser contexts (separate localStorage). */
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
  // the prompt shows on first open of each context
  await fillPrompt(ana, "Ana");
  await fillPrompt(bob, "Bob");
  for (const p of [ana, bob]) {
    await expect(art(p)).toBeVisible();
    await expect(chip(p)).toHaveText(/synced/i);
  }
  const anaId = await ana.evaluate(() => localStorage.getItem("cw.userId")!);
  const first = await call("read_canvas", { format: "elements" });
  mkdirSync(SHOTS, { recursive: true });
  return {
    call,
    ana,
    bob,
    anaId,
    screen: first.screen as string,
    phone: testInfo.project.name === "phone",
    shot: async (page, name) => {
      await page.screenshot({ path: `${SHOTS}/m2-${testInfo.project.name}-${name}.png` });
    },
    shot2: async (page, name) => {
      await page.screenshot({ path: `${SHOTS}/r2-${testInfo.project.name}-${name}.png` });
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

/** Add an element from the desktop panel or the phone bottom sheet. */
async function addFromPicker(s: Session, page: Page, name: string): Promise<void> {
  if (s.phone) {
    await page.locator(".toolbar").getByRole("button", { name: "Elements" }).click();
    await page.getByRole("dialog", { name: "Elements" }).getByRole("button", { name, exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Elements" })).toBeHidden();
  } else {
    await page.locator(".panel").getByRole("button", { name, exact: true }).click();
  }
}

/** Bounding box once it stopped moving (the phone scrolls the canvas above the edit sheet after a selection). */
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

/** Client coordinates of the centre of a canvas rect, from the live board box. */
async function centreOf(page: Page, size: { w: number; h: number }, r: { x: number; y: number; w: number; h: number }) {
  const box = await settledBox(page, ".board");
  const zoom = box.width / size.w;
  return { x: box.x + (r.x + r.w / 2) * zoom, y: box.y + (r.y + r.h / 2) * zoom, zoom };
}

interface Pointer {
  down(x: number, y: number): Promise<void>;
  moveTo(x: number, y: number): Promise<void>;
  up(): Promise<void>;
}

/** One pointer for both projects: the mouse on desktop, CDP touch events (real touch pointer events) on the phone. */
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
  const send = (type: string, pts: Array<{ x: number; y: number }>) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts });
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

async function tap(s: Session, page: Page, x: number, y: number): Promise<void> {
  const p = await pointer(s, page);
  await p.down(x, y);
  await p.up();
}

/** Select an element by tapping its centre. */
async function selectEl(s: Session, page: Page, el: Json, size: { w: number; h: number }): Promise<void> {
  const c = await centreOf(page, size, el.rect);
  await tap(s, page, c.x, c.y);
  await expect.poll(async () => anaSelection(s)).toContain(el.id);
}

async function selectionOf(s: Session, name: string): Promise<string[]> {
  const ctx = await s.call("get_context");
  return ctx.online.find((u: Json) => u.name === name)?.selection ?? [];
}
const anaSelection = (s: Session) => selectionOf(s, "Ana");

/** Ana adds a Button and it is the only element. */
async function addButton(s: Session): Promise<{ el: Json; size: { w: number; h: number } }> {
  await addFromPicker(s, s.ana, "Button");
  await expect.poll(async () => (await elements(s)).length).toBe(1);
  const read = await s.call("read_canvas", { format: "elements", screen: s.screen });
  return { el: read.elements[0], size: read.size };
}

test("prompt on first open, then both see each other's avatar", async ({ browser }, testInfo) => {
  const { client, call } = await connect();
  const ctxA = await browser.newContext(testInfo.project.use);
  const ctxB = await browser.newContext(testInfo.project.use);
  try {
    const { url } = await call("open_canvas");
    const ana = await ctxA.newPage();
    await ana.goto(url);
    const dialog = ana.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByPlaceholder("Name")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Start" })).toBeVisible();
    await fillPrompt(ana, "Ana");
    const bob = await openAs(ctxB, url, "Bob");
    await expect(ana.locator(".avatars .avatar", { hasText: "B" })).toBeVisible();
    await expect(ana.locator(".avatars .avatar[title=Bob]")).toBeVisible();
    await expect(bob.locator(".avatars .avatar[title=Ana]")).toBeVisible();
    // own avatar is not shown
    await expect(ana.locator(".avatars .avatar[title=Ana]")).toHaveCount(0);
    // a reload keeps the name: no prompt
    await ana.reload();
    await expect(art(ana)).toBeVisible();
    await expect(ana.getByRole("dialog")).toHaveCount(0);
  } finally {
    await ctxA.close();
    await ctxB.close();
    await client.close();
  }
});

test("Ana adds a Button, Bob sees it, read_canvas lists it", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    expect(await elements(s)).toEqual([]);
    await addFromPicker(s, s.ana, "Button");
    await expect.poll(async () => (await elements(s)).length).toBe(1);
    const [el] = await elements(s);
    expect(el!.type).toBe("btn");
    expect(el!.rect.w).toBeGreaterThan(0);
    await expect(art(s.bob)).toContainText("Button");
    await expect(art(s.ana)).toContainText("Button");
    await s.shot(s.ana, "added-ana");
    await s.shot(s.bob, "added-bob");
  } finally {
    await s.close();
  }
});

test("move and resize reach Bob and the model", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const { el, size } = await addButton(s);
    const r0 = el.rect as { x: number; y: number; w: number; h: number };
    await selectEl(s, s.ana, el, size);

    // move by +40,+40 canvas px
    const c = await centreOf(s.ana, size, r0);
    const ptr = await pointer(s, s.ana);
    await ptr.down(c.x, c.y);
    await ptr.moveTo(c.x + 40 * c.zoom, c.y + 40 * c.zoom);
    await ptr.up();
    await expect
      .poll(async () => {
        const r = (await elements(s))[0]!.rect;
        return r.x !== r0.x || r.y !== r0.y;
      })
      .toBe(true);
    const r1 = (await elements(s))[0]!.rect as typeof r0;
    expect(Math.abs(r1.x - (r0.x + 40))).toBeLessThanOrEqual(8);
    expect(Math.abs(r1.y - (r0.y + 40))).toBeLessThanOrEqual(8);
    expect(r1.x % 5).toBe(0);
    expect(r1.y % 5).toBe(0);
    expect(r1.w).toBe(r0.w);
    expect(r1.h).toBe(r0.h);
    // Bob's overlay-free view: the art moved too (his own selection box is not involved), so check geometry via the board
    await expect(art(s.bob)).toContainText("Button");

    // resize with the corner handle
    const handle = s.ana.locator(".handle");
    await expect(handle).toBeVisible();
    const hb = await settledBox(s.ana, ".handle");
    expect(hb.width).toBeGreaterThanOrEqual(44);
    expect(hb.height).toBeGreaterThanOrEqual(44);
    const hp = await pointer(s, s.ana);
    const hx = hb.x + hb.width / 2;
    const hy = hb.y + hb.height / 2;
    await hp.down(hx, hy);
    await hp.moveTo(hx + 40 * c.zoom, hy + 16 * c.zoom);
    await hp.up();
    await expect
      .poll(async () => {
        const r = (await elements(s))[0]!.rect;
        return r.w > r1.w && r.h > r1.h;
      })
      .toBe(true);
    const r2 = (await elements(s))[0]!.rect as typeof r0;
    expect(r2.x).toBe(r1.x);
    expect(r2.y).toBe(r1.y);
    await s.shot(s.ana, "moved-resized");
  } finally {
    await s.close();
  }
});

test("label, flag, duplicate, layer and delete", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const { el, size } = await addButton(s);
    await selectEl(s, s.ana, el, size);

    // label
    const label = s.ana.getByRole("textbox", { name: "Label" });
    await label.fill("Pay now");
    await label.press("Enter");
    await expect.poll(async () => (await elements(s))[0]!.props.label).toBe("Pay now");
    await expect(art(s.bob)).toContainText("Pay now");

    // flag
    const flag = s.ana.getByRole("button", { name: "Secondary", exact: true });
    await flag.click();
    await expect.poll(async () => (await elements(s))[0]!.props.flags).toContain(".s");
    await flag.click();
    await expect.poll(async () => (await elements(s))[0]!.props.flags).not.toContain(".s");

    // duplicate: two elements, the copy has the same label
    await s.ana.getByRole("button", { name: "Duplicate", exact: true }).click();
    await expect.poll(async () => (await elements(s)).length).toBe(2);
    const both = await elements(s);
    expect(both.map((e) => e.props.label)).toEqual(["Pay now", "Pay now"]);
    expect(new Set(both.map((e) => e.id)).size).toBe(2);

    // layer: whatever is selected moves one step in paint order
    await expect.poll(async () => (await anaSelection(s)).length).toBe(1);
    const sel = (await anaSelection(s))[0]!;
    const order = async () => (await elements(s)).map((e) => e.id as string);
    const before = await order();
    const wasTop = before[before.length - 1] === sel;
    await s.ana.getByRole("button", { name: wasTop ? /^(Layer down|Down)$/ : /^(Layer up|Up)$/ }).click();
    await expect.poll(order).not.toEqual(before);
    const after = await order();
    expect(after.indexOf(sel)).toBe(wasTop ? 0 : 1);

    // delete
    await s.ana.getByRole("button", { name: "Delete", exact: true }).click();
    await expect.poll(async () => (await elements(s)).length).toBe(1);
    expect((await order()).includes(sel)).toBe(false);
    await expect.poll(async () => (await anaSelection(s)).length).toBe(0);
  } finally {
    await s.close();
  }
});

test("selection shows in get_context and as Ana's outline for Bob", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const { el, size } = await addButton(s);
    // deselect first, then select by tap
    await s.ana.keyboard.press("Escape");
    if (s.phone) {
      const c = await centreOf(s.ana, size, { x: 0, y: size.h - 20, w: 10, h: 10 });
      await tap(s, s.ana, c.x, c.y);
    }
    await expect.poll(async () => (await anaSelection(s)).length).toBe(0);
    await selectEl(s, s.ana, el, size);

    const ctx = await s.call("get_context");
    const me = ctx.online.find((u: Json) => u.name === "Ana");
    expect(me.kind).toBe("human");
    expect(me.id).toBe(s.anaId);
    expect(me.selection).toEqual([el.id]);
    expect(ctx.lastHuman).not.toBeNull();
    const outline = s.bob.locator(".peer-box .tag", { hasText: /^Ana$/ });
    await expect(outline).toBeVisible();
    await s.shot(s.bob, "ana-selection");

    // read_canvas scope selection: only the selected element
    const sel = await s.call("read_canvas", { format: "elements", scope: "selection" });
    expect(sel.elements.map((e: Json) => e.id)).toEqual([el.id]);
  } finally {
    await s.close();
  }
});

test("Bob sees 'Ana is moving this' while she drags", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const { el, size } = await addButton(s);
    await selectEl(s, s.ana, el, size);
    const c = await centreOf(s.ana, size, el.rect);
    const ptr = await pointer(s, s.ana);
    await ptr.down(c.x, c.y);
    await ptr.moveTo(c.x + 30 * c.zoom, c.y + 30 * c.zoom);
    // not released yet
    const moving = s.bob.locator(".peer-box.moving .tag", { hasText: "Ana is moving this" });
    await expect(moving).toBeVisible();
    const ctx = await s.call("get_context");
    expect(ctx.online.find((u: Json) => u.name === "Ana").dragging).toBe(el.id);
    await s.shot(s.bob, "ana-moving");
    await ptr.up();
    await expect(moving).toHaveCount(0);
  } finally {
    await s.close();
  }
});

test("LLM edit on an element Ana moved after base is rejected", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const { el, size } = await addButton(s);
    const read = await s.call("read_canvas", { format: "elements", screen: s.screen });
    const base = read.base as number;
    await selectEl(s, s.ana, el, size);
    const r0 = el.rect as { x: number; y: number; w: number; h: number };
    const c = await centreOf(s.ana, size, r0);
    const ptr = await pointer(s, s.ana);
    await ptr.down(c.x, c.y);
    await ptr.moveTo(c.x + 40 * c.zoom, c.y + 40 * c.zoom);
    await ptr.up();
    await expect.poll(async () => (await elements(s))[0]!.rect.x).not.toBe(r0.x);

    const res = await s.call("edit_elements", {
      screen: s.screen,
      base,
      summary: "move it",
      ops: [{ op: "update", id: el.id, set: { x: 8, y: 8 } }],
    });
    expect(res.rejected).toHaveLength(1);
    const rej = res.rejected[0];
    expect(rej.id).toBe(el.id);
    expect(rej.editedBy).toBe(s.anaId);
    expect(rej.current).not.toBeNull();
    expect(rej.current.x).not.toBe(r0.x);
    // the element was not touched
    expect((await elements(s))[0]!.rect.x).not.toBe(8);
  } finally {
    await s.close();
  }
});

test("LLM edit shows 'Claude working' and Claude's outline on both pages", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const read = await s.call("read_canvas", { format: "elements", screen: s.screen });
    // no LLM state before any tool call touched the doc? read_canvas counts as activity, so only check after the edit
    const edit = await s.call("edit_elements", {
      screen: s.screen,
      base: read.base,
      summary: "add a button",
      ops: [{ op: "add", type: "btn", x: 16, y: 300, w: 160, h: 44, props: { label: "From Claude" } }],
    });
    expect(edit.rejected).toEqual([]);
    for (const p of [s.ana, s.bob]) {
      // D72: a tool call alone only counts as activity, the chip follows set_status
      await expect(p.locator(".chip.claude")).toHaveText("Claude idle");
      await expect(p.locator(".peer-box .tag", { hasText: /^Claude$/ })).toBeVisible();
      await expect(art(p)).toContainText("From Claude");
    }
    await s.call("set_status", { working: true });
    for (const p of [s.ana, s.bob]) await expect(p.locator(".chip.claude")).toHaveText("Claude working");
    await s.shot(s.ana, "claude-working");
    await s.call("set_status", { working: false });
    for (const p of [s.ana, s.bob]) await expect(p.locator(".chip.claude")).toHaveText("Claude idle");
  } finally {
    await s.close();
  }
});

test("tap targets are at least 44 px", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const small = async (page: Page, what: string): Promise<string[]> => {
      const out: string[] = [];
      const items = page.locator("button:visible, a:visible, [role=button]:visible, .handle");
      for (let i = 0; i < (await items.count()); i++) {
        const it = items.nth(i);
        const b = await it.boundingBox();
        if (!b) continue;
        if (b.width < 43.5 || b.height < 43.5) {
          const txt = ((await it.getAttribute("aria-label")) ?? (await it.innerText()) ?? "").trim().slice(0, 30);
          out.push(`${what}: "${txt}" ${Math.round(b.width)}x${Math.round(b.height)}`);
        }
      }
      return out;
    };
    const bad: string[] = [];
    bad.push(...(await small(s.ana, "idle")));
    // picker open
    if (s.phone) {
      await s.ana.locator(".toolbar").getByRole("button", { name: "Elements" }).click();
      await expect(s.ana.getByRole("dialog", { name: "Elements" })).toBeVisible();
      await s.shot(s.ana, "elements-sheet");
      bad.push(...(await small(s.ana, "elements sheet")));
      await s.ana.getByRole("dialog", { name: "Elements" }).getByRole("button", { name: "Button", exact: true }).click();
    } else {
      await s.shot(s.ana, "elements-panel");
      bad.push(...(await small(s.ana, "elements panel")));
      await s.ana.locator(".panel").getByRole("button", { name: "Button", exact: true }).click();
    }
    // element selected: property bar / edit sheet
    await expect.poll(async () => (await anaSelection(s)).length).toBe(1);
    await expect(s.ana.getByRole("textbox", { name: "Label" })).toBeVisible();
    await s.shot(s.ana, "edit-controls");
    bad.push(...(await small(s.ana, "edit controls")));
    // zoom control with the layer list open
    await s.ana.getByRole("button", { name: "Layers", exact: true }).click();
    await expect(s.ana.getByRole("dialog", { name: "Layers" })).toBeVisible();
    bad.push(...(await small(s.ana, "layer list")));
    expect(bad).toEqual([]);
  } finally {
    await s.close();
  }
});

// ---- round 2 ----

/** The LLM adds elements (x,y required), with the base of a fresh read. */
async function llmAdd(s: Session, ops: Json[]): Promise<void> {
  const read = await s.call("read_canvas", { format: "elements", screen: s.screen });
  const res = await s.call("edit_elements", { screen: s.screen, base: read.base, summary: "add", ops });
  expect(res.rejected).toEqual([]);
}

test("D77: the elements list has all 38 types in six groups, with search", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    let box = s.ana.locator(".panel");
    if (s.phone) {
      await s.ana.locator(".toolbar").getByRole("button", { name: "Elements" }).click();
      box = s.ana.getByRole("dialog", { name: "Elements" });
    }
    await expect(box).toBeVisible();
    await expect(box.locator("h3")).toHaveText(["Basic", "Form", "Bars", "Overlays", "Text", "Full-screen"]);
    await expect(box.locator("button.type")).toHaveCount(38);
    await s.shot2(s.ana, "elements-grouped");
    await box.getByRole("searchbox", { name: "Search elements" }).fill("drop");
    await expect(box.locator("button.type")).toHaveText(["Dropdown"]);
    await expect(box.locator("h3")).toHaveText(["Form"]);
  } finally {
    await s.close();
  }
});

test("D73 + D76: the layer list selects a dim; zoom works on both layouts", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    await llmAdd(s, [
      { op: "add", type: "btn", x: 40, y: 200, w: 160, h: 44, props: { label: "Under" } },
      { op: "add", type: "dim", x: 0, y: 0 },
    ]);
    const dim = (await elements(s)).find((e) => e.type === "dim")!;
    await expect(s.ana.locator(".art svg")).toBeVisible();

    // zoom: -, %, +; % resets to fit
    const pct = s.ana.locator(".zoom .pct");
    await expect(pct).toBeVisible();
    const fit = await pct.innerText();
    const w0 = (await settledBox(s.ana, ".board")).width;
    await s.ana.getByRole("button", { name: "Zoom in" }).click();
    await expect(pct).not.toHaveText(fit);
    expect((await settledBox(s.ana, ".board")).width).toBeGreaterThan(w0);
    await s.ana.getByRole("button", { name: "Zoom out" }).click();
    await s.ana.getByRole("button", { name: "Zoom out" }).click();
    expect((await settledBox(s.ana, ".board")).width).toBeLessThan(w0);
    await pct.click();
    await expect(pct).toHaveText(fit);

    // the canvas never selects a dim, the layer list does (top first)
    const toggle = s.ana.getByRole("button", { name: "Layers", exact: true });
    await toggle.click();
    const list = s.ana.getByRole("dialog", { name: "Layers" });
    await expect(list.getByRole("button")).toHaveCount(2);
    await expect(list.getByRole("button").first()).toContainText("Dim");
    await expect(list.getByRole("button").last()).toContainText("Under");
    await s.shot2(s.ana, "layers");
    await list.getByRole("button", { name: /^Dim/ }).click();
    await expect(list).toBeHidden();
    await expect.poll(async () => anaSelection(s)).toEqual([dim.id]);
    await s.shot2(s.ana, "layers-selected-dim");
  } finally {
    await s.close();
  }
});

test("D74: a line has two end-point handles and no corner handle", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    await llmAdd(s, [{ op: "add", type: "l", x: 40, y: 200, w: 200, h: 0 }]);
    const read = await s.call("read_canvas", { format: "elements", screen: s.screen });
    const line = read.elements[0];
    const size = read.size as { w: number; h: number };
    await selectEl(s, s.ana, line, size);
    const ends = s.ana.locator(".handle.endpoint");
    await expect(ends).toHaveCount(2);
    await expect(s.ana.getByRole("separator", { name: "Resize" })).toHaveCount(0);
    for (const which of ["start", "end"]) {
      const b = await settledBox(s.ana, `.handle.endpoint.${which}`);
      expect(b.width).toBeGreaterThanOrEqual(44);
      expect(b.height).toBeGreaterThanOrEqual(44);
    }
    await s.shot2(s.ana, "line-handles");

    // drag the end by +40,+40: the start stays
    const z = (await centreOf(s.ana, size, line.rect)).zoom;
    let hb = await settledBox(s.ana, ".handle.endpoint.end");
    const ptr = await pointer(s, s.ana);
    await ptr.down(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await ptr.moveTo(hb.x + hb.width / 2 + 40 * z, hb.y + hb.height / 2 + 40 * z);
    await ptr.up();
    await expect.poll(async () => (await elements(s))[0]!.rect.h).toBeGreaterThan(30);
    const r1 = (await elements(s))[0]!.rect as { x: number; y: number; w: number; h: number };
    expect(Math.abs(r1.x - 40)).toBeLessThanOrEqual(5);
    expect(Math.abs(r1.y - 200)).toBeLessThanOrEqual(5);
    expect(Math.abs(r1.w - 240)).toBeLessThanOrEqual(5);
    expect(Math.abs(r1.h - 40)).toBeLessThanOrEqual(5);

    // drag the end back across the start (negative w/h): the rect is normalised
    hb = await settledBox(s.ana, ".handle.endpoint.end");
    const p2 = await pointer(s, s.ana);
    await p2.down(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await p2.moveTo(hb.x + hb.width / 2 - 260 * z, hb.y + hb.height / 2 - 80 * z);
    await p2.up();
    await expect.poll(async () => (await elements(s))[0]!.rect.x).toBeLessThan(35);
    const r2 = (await elements(s))[0]!.rect as { x: number; y: number; w: number; h: number };
    expect(Math.abs(r2.x - 20)).toBeLessThanOrEqual(5);
    expect(Math.abs(r2.y - 160)).toBeLessThanOrEqual(5);
    expect(Math.abs(r2.w - 20)).toBeLessThanOrEqual(5);
    expect(Math.abs(r2.h - 40)).toBeLessThanOrEqual(5);
    await s.shot2(s.ana, "line-moved");
  } finally {
    await s.close();
  }
});

test("D75: steppers set .rN and the text size", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    await addButton(s);
    const flags = async () => (await elements(s)).find((e) => e.type === "btn")!.props.flags as string[];
    await s.ana.getByRole("button", { name: "Increase radius" }).click();
    await expect.poll(flags).toContain(".r8");
    await s.ana.getByRole("button", { name: "Increase radius" }).click();
    await expect.poll(flags).toContain(".r10");
    await s.ana.getByRole("button", { name: "Decrease radius" }).click();
    await expect.poll(flags).toContain(".r8");
    await expect(s.ana.getByRole("group", { name: "Radius" }).locator("output")).toHaveText("8");
    await s.shot2(s.ana, "steppers");

    // the phone edit sheet covers the toolbar: deselect first
    await s.ana.keyboard.press("Escape");
    await addFromPicker(s, s.ana, "Text");
    await expect.poll(async () => (await elements(s)).length).toBe(2);
    const text = async () => (await elements(s)).find((e) => e.type === "t")!;
    await s.ana.getByRole("button", { name: "Increase size" }).click();
    await expect.poll(async () => (await text()).props.size).toBe(16);
    await s.ana.getByRole("button", { name: "Decrease size" }).click();
    await expect.poll(async () => (await text()).props.size).toBe(15);
  } finally {
    await s.close();
  }
});

test("D71: Shift snaps to 10 px (desktop), the default grid is 5 px", async ({ browser }, testInfo) => {
  test.skip(testInfo.project.name === "phone", "keyboard modifier");
  const s = await session(browser, testInfo);
  try {
    const { el, size } = await addButton(s);
    await selectEl(s, s.ana, el, size);
    const c = await centreOf(s.ana, size, el.rect);
    await s.ana.keyboard.down("Shift");
    const ptr = await pointer(s, s.ana);
    await ptr.down(c.x, c.y);
    await ptr.moveTo(c.x + 33 * c.zoom, c.y + 27 * c.zoom);
    await ptr.up();
    await s.ana.keyboard.up("Shift");
    await expect.poll(async () => (await elements(s))[0]!.rect.x).not.toBe(el.rect.x);
    const r = (await elements(s))[0]!.rect;
    expect(r.x % 10).toBe(0);
    expect(r.y % 10).toBe(0);
    // Ctrl+D duplicates one grid step (5 px) off
    await s.ana.keyboard.press("Control+d");
    await expect.poll(async () => (await elements(s)).length).toBe(2);
    const [a, b] = await elements(s);
    expect(b!.rect.x - a!.rect.x).toBe(5);
    expect(b!.rect.y - a!.rect.y).toBe(5);
  } finally {
    await s.close();
  }
});

test("R2: a second finger does not leave 'is moving' stuck", async ({ browser }, testInfo) => {
  const s = await session(browser, testInfo);
  try {
    const { el, size } = await addButton(s);
    await selectEl(s, s.ana, el, size);
    const c = await centreOf(s.ana, size, el.rect);
    const cdp = await s.ana.context().newCDPSession(s.ana);
    const send = (type: string, pts: Array<{ x: number; y: number; id: number }>) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts });
    const f1 = (dx: number, dy: number) => ({ x: c.x + dx, y: c.y + dy, id: 1 });
    // the second finger lands on the canvas: above the phone edit sheet, below the desktop property bar
    const f2 = { x: c.x - 4, y: s.phone ? c.y - 60 : c.y + 120, id: 2 };
    await send("touchStart", [f1(0, 0)]);
    for (let i = 1; i <= 6; i++) await send("touchMove", [f1(i * 5, i * 5)]);
    const moving = s.bob.locator(".peer-box.moving .tag", { hasText: "Ana is moving this" });
    await expect(moving).toBeVisible();
    // M6 (D30): the second finger cancels the one-finger gesture (no write) and starts a pinch
    await send("touchStart", [f1(30, 30), f2]);
    await send("touchMove", [f1(35, 35), { ...f2, x: f2.x + 20 }]);
    await expect(moving).toHaveCount(0);
    // both fingers lift
    await send("touchEnd", []);
    await expect(moving).toHaveCount(0);
    expect((await elements(s))[0]!.rect.x).toBe(el.rect.x);
    await expect.poll(async () => (await s.call("get_context")).online.find((u: Json) => u.name === "Ana").dragging).toBeNull();
    // and the next drag works
    const ptr = await pointer(s, s.ana);
    const c2 = await centreOf(s.ana, size, (await elements(s))[0]!.rect);
    await ptr.down(c2.x, c2.y);
    await ptr.moveTo(c2.x + 20 * c2.zoom, c2.y);
    await expect(moving).toBeVisible();
    await ptr.up();
    await expect(moving).toHaveCount(0);
  } finally {
    await s.close();
  }
});
