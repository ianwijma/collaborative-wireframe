import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Page, TestInfo } from "@playwright/test";
import { expect, test } from "@playwright/test";
import WebSocket from "ws";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import { art, callRaw, chip, connect, fillPrompt, type Call, type Json } from "./helpers";

/** The stand-in for `tailscale`. Every cw process of this file gets CW_TAILSCALE, so the real binary is never run. */
const FAKE_TS = fileURLToPath(new URL("../fixtures/fake-tailscale.mjs", import.meta.url));

interface App {
  call: Call;
  url: string;
  port: number;
  token: string;
  home: string;
  tmp: string;
  tsLog: string;
  tsPid: string;
  ctx: BrowserContext;
  page: Page;
  phone: boolean;
  client: Awaited<ReturnType<typeof connect>>["client"];
  close: () => Promise<void>;
}

function tsEnv(dir: string, mode: string, tsPath = FAKE_TS): Record<string, string> {
  return {
    CW_TAILSCALE: tsPath,
    FAKE_TS_MODE: mode,
    FAKE_TS_LOG: join(dir, "ts.log"),
    FAKE_TS_PIDFILE: join(dir, "ts.pid"),
  };
}

/** `cw mcp` with a fake tailscale + one browser tab (touch enabled, also on the desktop project) that answered the name prompt. */
async function openApp(browser: Browser, testInfo: TestInfo, o: { mode?: string; tsPath?: string; env?: Record<string, string>; element?: boolean } = {}): Promise<App> {
  const tmp = mkdtempSync(join(tmpdir(), "cw-m6-"));
  const env = { ...tsEnv(tmp, o.mode ?? "ok", o.tsPath), ...o.env };
  const { client, call, home } = await connect({ env });
  const ctx = await browser.newContext({ ...testInfo.project.use, hasTouch: true });
  const { url } = await call("open_canvas");
  if (o.element !== false) await addButton(call);
  const page = await ctx.newPage();
  await page.goto(url);
  await fillPrompt(page, "Ana");
  await expect(art(page)).toBeVisible();
  await expect(chip(page)).toHaveText(/synced/i);
  const u = new URL(url);
  return {
    call,
    url,
    port: Number(u.port),
    token: u.searchParams.get("token")!,
    home,
    tmp,
    tsLog: env.FAKE_TS_LOG,
    tsPid: env.FAKE_TS_PIDFILE,
    ctx,
    page,
    phone: testInfo.project.name === "phone",
    client,
    close: async () => {
      await ctx.close();
      await client.close();
    },
  };
}

async function addButton(call: Call): Promise<Json> {
  const r = await call("read_canvas", { format: "elements" });
  const res = await call("edit_elements", {
    screen: r.screen,
    base: r.base,
    summary: "Add a button",
    ops: [{ op: "add", type: "btn", x: 40, y: 40, w: 140, h: 44, props: { label: "Hello" } }],
  });
  expect(res.rejected).toEqual([]);
  return (await call("read_canvas", { format: "elements" })).elements[0];
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
}

// ---- touch -------------------------------------------------------------------------------------------------------

type Pt = { x: number; y: number };
interface Fingers {
  down(a: Pt, b: Pt): Promise<void>;
  move(a: Pt, b: Pt, steps?: number): Promise<void>;
  up(): Promise<void>;
}

async function fingers(page: Page): Promise<Fingers> {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: string, pts: Array<Pt & { id: number }>) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts });
  const pair = (a: Pt, b: Pt) => [
    { ...a, id: 1 },
    { ...b, id: 2 },
  ];
  let at: [Pt, Pt] = [
    { x: 0, y: 0 },
    { x: 0, y: 0 },
  ];
  return {
    down: async (a, b) => {
      at = [a, b];
      await send("touchStart", pair(a, b));
    },
    move: async (a, b, steps = 10) => {
      const [fa, fb] = at;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        await send("touchMove", pair({ x: fa.x + (a.x - fa.x) * t, y: fa.y + (a.y - fa.y) * t }, { x: fb.x + (b.x - fb.x) * t, y: fb.y + (b.y - fb.y) * t }));
      }
      at = [a, b];
    },
    up: async () => {
      await send("touchEnd", []);
    },
  };
}

const board = (page: Page) => page.getByTestId("canvas-board");
const zoomOf = async (page: Page): Promise<number> => Number(await board(page).getAttribute("data-zoom"));

/** Board box once it stopped moving. */
async function settled(page: Page) {
  let prev = await board(page).boundingBox();
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(100);
    const cur = await board(page).boundingBox();
    if (prev && cur && prev.x === cur.x && prev.y === cur.y && prev.width === cur.width) return cur;
    prev = cur;
  }
  return prev!;
}

/** Spread (or squeeze) two fingers around `mid`, horizontal, from half-distance `from` to `to`. */
async function pinch(page: Page, mid: Pt, from: number, to: number): Promise<void> {
  const f = await fingers(page);
  await f.down({ x: mid.x - from, y: mid.y }, { x: mid.x + from, y: mid.y });
  await f.move({ x: mid.x - to, y: mid.y }, { x: mid.x + to, y: mid.y });
  await f.up();
}

test("pinch zooms in and out around the finger midpoint; a pinch never moves an element", async ({ browser }, testInfo) => {
  const app = await openApp(browser, testInfo);
  try {
    const { page } = app;
    const before = (await app.call("read_canvas", { format: "elements" })).elements[0];
    const box0 = await settled(page);
    const z0 = await zoomOf(page);
    // midpoint left of the board centre, so the anchor is not trivially the centre
    const mid = { x: box0.x + box0.width * 0.4, y: box0.y + box0.height * 0.5 };
    const anchor = { x: (mid.x - box0.x) / z0, y: (mid.y - box0.y) / z0 };

    await pinch(page, mid, 40, 90);
    await expect.poll(() => zoomOf(page)).toBeGreaterThan(z0 * 1.5);
    const z1 = await zoomOf(page);
    const box1 = await settled(page);
    const under = { x: (mid.x - box1.x) / z1, y: (mid.y - box1.y) / z1 };
    // the canvas point under the midpoint is still under it (within a few screen px). An axis on which the zoomed
    // board still fits the view is centred, not scrolled: nothing to anchor there.
    const sb = (await page.getByTestId("canvas-scroller").boundingBox())!;
    let checked = 0;
    if (box1.width > sb.width) {
      expect(Math.abs(under.x - anchor.x) * z1).toBeLessThan(8);
      checked++;
    }
    if (box1.height > sb.height) {
      expect(Math.abs(under.y - anchor.y) * z1).toBeLessThan(8);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);

    // pinch out: smaller again
    const mid2 = { x: box1.x + Math.min(box1.width, 300) / 2, y: box1.y + Math.min(box1.height, 300) / 2 };
    const vis = await page.getByTestId("canvas-scroller").boundingBox();
    const m = vis ? { x: vis.x + vis.width / 2, y: vis.y + vis.height / 2 } : mid2;
    await pinch(page, m, 100, 40);
    await expect.poll(() => zoomOf(page)).toBeLessThan(z1 * 0.8);

    // nothing was written, nothing is selected or moved
    const after = (await app.call("read_canvas", { format: "elements" })).elements[0];
    expect(after.rect).toEqual(before.rect);
    const hist = await app.call("read_canvas", { format: "elements" });
    expect(hist.elements).toHaveLength(1);
  } finally {
    await app.close();
  }
});

test("a pinch that starts on a selected element does not move it", async ({ browser }, testInfo) => {
  const app = await openApp(browser, testInfo);
  try {
    const { page } = app;
    const before = (await app.call("read_canvas", { format: "elements" })).elements[0];
    const box = await settled(page);
    const z = await zoomOf(page);
    const c = { x: box.x + (before.rect.x + before.rect.w / 2) * z, y: box.y + (before.rect.y + before.rect.h / 2) * z };
    // select by a tap, then pinch with one finger on the element
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [c] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(async () => (await app.call("get_context")).online.find((u: Json) => u.name === "Ana")?.selection ?? []).toContain(before.id);
    const f2 = await fingers(page);
    await f2.down({ x: c.x - 10, y: c.y }, { x: c.x + 40, y: c.y });
    await f2.move({ x: c.x - 60, y: c.y - 20 }, { x: c.x + 90, y: c.y + 20 });
    await f2.up();
    await page.waitForTimeout(300);
    const after = (await app.call("read_canvas", { format: "elements" })).elements[0];
    expect(after.rect).toEqual(before.rect);
  } finally {
    await app.close();
  }
});

test("two fingers moving together pan the zoomed canvas", async ({ browser }, testInfo) => {
  const app = await openApp(browser, testInfo);
  try {
    const { page } = app;
    const box0 = await settled(page);
    const z0 = await zoomOf(page);
    await pinch(page, { x: box0.x + box0.width * 0.3, y: box0.y + box0.height * 0.3 }, 30, 90);
    await expect.poll(() => zoomOf(page)).toBeGreaterThan(z0 * 1.8);
    const z1 = await zoomOf(page);
    const scroller = page.getByTestId("canvas-scroller");
    const sb = (await scroller.boundingBox())!;
    const scrollOf = () => scroller.evaluate((el) => ({ x: el.scrollLeft, y: el.scrollTop }));
    await page.waitForTimeout(200);
    const s0 = await scrollOf();
    const mid = { x: sb.x + sb.width / 2, y: sb.y + sb.height / 2 };
    const f = await fingers(page);
    await f.down({ x: mid.x - 40, y: mid.y }, { x: mid.x + 40, y: mid.y });
    await f.move({ x: mid.x - 40 - 70, y: mid.y - 50 }, { x: mid.x + 40 - 70, y: mid.y - 50 });
    await f.up();
    await page.waitForTimeout(200);
    const s1 = await scrollOf();
    // fingers went left/up: the content moved with them, so the scroll offsets grew
    expect(s1.x + s1.y).toBeGreaterThan(s0.x + s0.y + 20);
    // same distance between the fingers: the zoom stays
    expect(Math.abs((await zoomOf(page)) - z1)).toBeLessThan(0.02);
  } finally {
    await app.close();
  }
});

// ---- 44 px audit -------------------------------------------------------------------------------------------------

/** Visible controls whose box is smaller than 44x44 CSS px (radios and checkboxes count by their label). */
async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const sel = "button, input:not([type=hidden]), select, textarea, a[href], [role=button], [role=menuitem], [role=tab], .handle";
    for (const el of document.querySelectorAll<HTMLElement>(sel)) {
      let t: HTMLElement = el;
      if (el instanceof HTMLInputElement && (el.type === "radio" || el.type === "checkbox")) t = el.closest("label") ?? el;
      if (!t.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const r = t.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.width < 43.5 || r.height < 43.5) {
        const label = el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 24) ?? "";
        out.push(`${el.tagName.toLowerCase()}.${String(el.className)} "${label}" ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
    }
    return out;
  });
}

const menu = (page: Page) => page.getByRole("button", { name: "Menu" });

test("phone: every control is at least 44x44 (editor, selection sheet, elements, menu, timeline, share card)", async ({ browser }, testInfo) => {
  test.skip(testInfo.project.name !== "phone", "the 44 px audit is for the phone viewport");
  const app = await openApp(browser, testInfo);
  try {
    const { page } = app;
    const bad: Record<string, string[]> = {};
    const audit = async (where: string) => {
      const r = await smallTargets(page);
      if (r.length > 0) bad[where] = r;
    };
    await audit("editor");

    // select the element: edit sheet + handles
    const el = (await app.call("read_canvas", { format: "elements" })).elements[0];
    const box = await settled(page);
    const z = await zoomOf(page);
    const c = { x: box.x + (el.rect.x + el.rect.w / 2) * z, y: box.y + (el.rect.y + el.rect.h / 2) * z };
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [c] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(async () => (await app.call("get_context")).online.find((u: Json) => u.name === "Ana")?.selection ?? []).toContain(el.id);
    await page.waitForTimeout(400);
    await audit("selection");
    // a fresh page: the edit sheet covers the toolbar while something is selected
    await page.reload();
    await expect(art(page)).toBeVisible();
    await expect(chip(page)).toHaveText(/synced/i);

    // elements sheet
    await page.locator(".toolbar").getByRole("button", { name: "Elements" }).click();
    await expect(page.getByRole("dialog", { name: "Elements" })).toBeVisible();
    await audit("elements sheet");
    await page.keyboard.press("Escape");
    if (await page.getByRole("dialog", { name: "Elements" }).isVisible()) await page.locator(".backdrop").first().click({ position: { x: 5, y: 5 } });

    // menu
    await menu(page).click();
    await expect(page.getByRole("menu", { name: "Menu" })).toBeVisible();
    await audit("menu");
    await page.getByRole("menuitem", { name: "Timeline" }).click();
    await page.waitForTimeout(400);
    await audit("timeline");
    await page.getByRole("dialog", { name: "Timeline" }).getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("dialog", { name: "Timeline" })).toBeHidden();

    // share card: before and while live
    await menu(page).click();
    await page.getByRole("menuitem", { name: "Share public link" }).click();
    await expect(page.getByTestId("share-start")).toBeVisible();
    await audit("share card (before)");
    await page.getByTestId("share-start").click();
    await expect(page.getByTestId("share-url")).toBeVisible();
    await audit("share card (live)");
    await page.getByTestId("share-stop").click();
    await expect(page.getByTestId("share-start")).toBeVisible();

    expect(bad).toEqual({});
  } finally {
    await app.close();
  }
});

// ---- share -------------------------------------------------------------------------------------------------------

async function openShare(page: Page): Promise<void> {
  await menu(page).click();
  await page.getByRole("menuitem", { name: "Share public link" }).click();
  await expect(page.getByRole("dialog", { name: "Public link" })).toBeVisible();
}

/** The local port of the public listener: the fake funnel logs the `http://127.0.0.1:<port>` it was told to proxy. */
function publicPortOf(logFile: string): number {
  const lines = readFileSync(logFile, "utf8").split("\n").filter(Boolean);
  for (const l of lines) {
    const args = JSON.parse(l) as string[];
    if (args[0] !== "funnel") continue;
    const m = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(args.find((a) => a.startsWith("http://")) ?? "");
    if (m) return Number(m[1]);
  }
  throw new Error("fake tailscale never saw a funnel call");
}

async function startShare(app: App): Promise<{ shareUrl: URL; publicPort: number; localUrl: string }> {
  await openShare(app.page);
  await app.page.getByTestId("share-start").click();
  await expect(app.page.getByTestId("share-url")).toBeVisible();
  const shareUrl = new URL(await app.page.getByTestId("share-url").inputValue());
  const publicPort = publicPortOf(app.tsLog);
  return { shareUrl, publicPort, localUrl: `http://127.0.0.1:${publicPort}${shareUrl.pathname}${shareUrl.search}` };
}

async function httpStatus(url: string): Promise<number> {
  return (await fetch(url, { redirect: "manual" })).status;
}

function wsStatus(url: string): Promise<number | "open"> {
  return new Promise((res) => {
    const ws = new WebSocket(url);
    ws.on("open", () => {
      ws.close();
      res("open");
    });
    ws.on("unexpected-response", (_q, r) => {
      res(r.statusCode ?? 0);
      r.resume();
    });
    ws.on("error", () => undefined);
  });
}

test("share: start shows the .ts.net link with its token, a QR and the expiry; stop turns it off", async ({ browser }, testInfo) => {
  const app = await openApp(browser, testInfo);
  try {
    const { page } = app;
    await openShare(page);
    await expect(page.getByText("Anyone with the link can view. Nobody can edit.")).toBeVisible();
    await page.getByTestId("share-start").click();
    const url = page.getByTestId("share-url");
    await expect(url).toBeVisible();
    const link = new URL(await url.inputValue());
    expect(link.hostname).toMatch(/\.ts\.net$/);
    expect(link.searchParams.get("token")).toBeTruthy();
    expect(link.searchParams.get("token")).not.toBe(app.token);
    expect(link.searchParams.get("view")).toBe("1");
    await expect(page.getByTestId("share-qr").locator("svg")).toBeVisible();
    await expect(page.getByTestId("share-status")).toHaveText(/Link is live/);
    await expect(page.getByTestId("share-expires")).toHaveText(/Expires in \d+ min/);
    await expect(page.getByTestId("share-copy")).toBeVisible();

    // the funnel child runs, and stop ends it
    const pid = Number(readFileSync(app.tsPid, "utf8"));
    expect(alive(pid)).toBe(true);
    await page.getByTestId("share-stop").click();
    await expect(page.getByTestId("share-start")).toBeVisible();
    await expect(page.getByTestId("share-url")).toHaveCount(0);
    await expect(page.getByTestId("share-qr")).toHaveCount(0);
    const status = await (await fetch(`http://127.0.0.1:${app.port}/api/share?token=${app.token}`)).json();
    expect(status.state).toBe("off");
    await expect.poll(() => alive(pid)).toBe(false);
  } finally {
    await app.close();
  }
});

test("share: the viewer sees the canvas, cannot edit, and the two tokens stay on their own listeners", async ({ browser }, testInfo) => {
  const app = await openApp(browser, testInfo);
  const cleanup: Array<() => unknown> = [];
  try {
    const { shareUrl, publicPort, localUrl } = await startShare(app);
    const shareToken = shareUrl.searchParams.get("token")!;
    const before = await app.call("read_canvas", { format: "elements" });

    // a viewer in a browser of its own: the canvas, no edit controls
    const vctx = await browser.newContext({ ...testInfo.project.use });
    cleanup.push(() => vctx.close());
    const v = await vctx.newPage();
    await v.goto(localUrl);
    await expect(v.getByTestId("viewer")).toBeVisible();
    await expect(v.getByTestId("viewer-badge")).toBeVisible();
    await expect(v.getByTestId("viewer-screens")).toBeVisible();
    await expect(v.getByTestId("canvas-board")).toBeVisible();
    await expect(art(v)).toBeVisible();
    await expect(v.getByRole("dialog")).toHaveCount(0); // no name prompt for viewers
    await expect(v.getByRole("button", { name: "Menu" })).toHaveCount(0);
    await expect(v.locator(".toolbar")).toHaveCount(0);
    await expect(v.locator(".panel").getByRole("button", { name: "Button", exact: true })).toHaveCount(0);
    await expect(v.getByRole("button", { name: /undo/i })).toHaveCount(0);
    await expect(v.locator(".handle")).toHaveCount(0);
    // tapping/dragging the element in the viewer changes nothing
    const board = (await v.getByTestId("canvas-board").boundingBox())!;
    const z = Number(await v.getByTestId("canvas-board").getAttribute("data-zoom"));
    const r = before.elements[0].rect;
    const cx = board.x + (r.x + r.w / 2) * z;
    const cy = board.y + (r.y + r.h / 2) * z;
    if (!app.phone) {
      await v.mouse.move(cx, cy);
      await v.mouse.down();
      await v.mouse.move(cx + 60, cy + 40, { steps: 6 });
      await v.mouse.up();
    }
    await expect(v.locator(".handle")).toHaveCount(0);

    // an edit attempt through the viewer socket (a real Yjs client with the share token) is dropped
    const d = new Y.Doc();
    const provider = new WebsocketProvider(`ws://127.0.0.1:${publicPort}/sync`, "default", d, {
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      params: { token: shareToken },
      disableBc: true,
    });
    cleanup.push(() => provider.destroy());
    await expect.poll(() => provider.synced).toBe(true);
    expect(d.getMap("screens").size).toBeGreaterThan(0); // it can read
    d.transact(() => {
      d.getMap("screens").clear();
      d.getMap("meta").set("name", "HACKED");
    });
    d.getMap("probe").set("x", 1);
    provider.awareness.setLocalState({ user: { id: "v", name: "Viewer" } });
    await new Promise((res) => setTimeout(res, 800));
    const after = await app.call("read_canvas", { format: "elements" });
    expect(after.elements).toEqual(before.elements);
    expect(after.base).toBe(before.base);
    const ctxInfo = await app.call("get_context");
    expect(JSON.stringify(ctxInfo)).not.toContain("HACKED");
    expect(ctxInfo.online.map((u: Json) => u.name)).not.toContain("Viewer");
    // the editor tab still shows its element
    await expect(art(app.page)).toBeVisible();

    // tokens: the main token is worthless on the public listener, the share token on the main one
    const pub = `http://127.0.0.1:${publicPort}`;
    const main = `http://127.0.0.1:${app.port}`;
    expect(await httpStatus(`${pub}/?doc=default&token=${app.token}&view=1`)).toBe(403);
    expect(await httpStatus(`${pub}/?doc=default&view=1`)).toBe(403);
    expect(await httpStatus(`${pub}/api/share?token=${shareToken}`)).toBe(404);
    expect(await httpStatus(`${pub}/api/share?token=${app.token}`)).toBe(404);
    expect(await wsStatus(`ws://127.0.0.1:${publicPort}/sync/default?token=${app.token}`)).toBe(403);
    expect(await httpStatus(`${main}/?doc=default&token=${shareToken}`)).toBe(403);
    expect(await httpStatus(`${main}/api/share?token=${shareToken}`)).toBe(403);
    expect(await wsStatus(`ws://127.0.0.1:${app.port}/sync/default?token=${shareToken}`)).toBe(403);
    expect(await httpStatus(`${main}/api/share?token=${app.token}`)).toBe(200);
  } finally {
    for (const c of cleanup.reverse()) await Promise.resolve(c()).catch(() => undefined);
    await app.close();
  }
});

test("phone: one finger pans the board in the viewer", async ({ browser }, testInfo) => {
  test.skip(testInfo.project.name !== "phone", "one-finger touch pan is for the phone viewport");
  const app = await openApp(browser, testInfo);
  try {
    const { localUrl } = await startShare(app);
    const vctx = await browser.newContext({ ...testInfo.project.use });
    try {
      const v = await vctx.newPage();
      await v.goto(localUrl);
      await expect(art(v)).toBeVisible();
      for (let i = 0; i < 6; i++) await v.getByRole("button", { name: "Zoom in" }).click();
      const sc = v.getByTestId("canvas-scroller");
      const max = await sc.evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(max).toBeGreaterThan(100);
      await sc.evaluate((el) => {
        el.scrollLeft = 0;
        el.scrollTop = 0;
      });
      const box = (await sc.boundingBox())!;
      const x0 = box.x + box.width * 0.8;
      const y = box.y + box.height * 0.5;
      const cdp = await vctx.newCDPSession(v);
      const send = (type: string, x: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }] });
      await send("touchStart", x0);
      for (let i = 1; i <= 12; i++) await send("touchMove", x0 - i * 15);
      await send("touchEnd", 0);
      await expect.poll(() => sc.evaluate((el) => el.scrollLeft)).toBeGreaterThan(40);
    } finally {
      await vctx.close();
    }
  } finally {
    await app.close();
  }
});

test("share: not installed shows the install hint",async ({ browser }, testInfo) => {
  // a path that does not exist: the spawn fails with ENOENT; the real tailscale is never looked up
  const app = await openApp(browser, testInfo, { tsPath: "/nonexistent/cw-fake-tailscale-missing" });
  try {
    await openShare(app.page);
    await app.page.getByTestId("share-start").click();
    const err = app.page.getByTestId("share-error");
    await expect(err).toBeVisible();
    await expect(err).toContainText("Tailscale is not installed");
    await expect(err).toContainText("Install Tailscale and log in");
    await expect(app.page.getByTestId("share-url")).toHaveCount(0);
    await expect(app.page.getByTestId("share-start")).toBeVisible();
  } finally {
    await app.close();
  }
});

test("share: Funnel not allowed shows the hint and the enable link", async ({ browser }, testInfo) => {
  const app = await openApp(browser, testInfo, { mode: "not-allowed" });
  try {
    await openShare(app.page);
    await app.page.getByTestId("share-start").click();
    const err = app.page.getByTestId("share-error");
    await expect(err).toBeVisible();
    await expect(err).toContainText("Funnel is off for your tailnet");
    await expect(err.getByRole("link")).toHaveAttribute("href", /login\.tailscale\.com\/f\/funnel/);
    await expect(app.page.getByTestId("share-url")).toHaveCount(0);
  } finally {
    await app.close();
  }
});

// ---- open on phone ----------------------------------------------------------------------------------------------

test("Open on phone: a QR and the address with the token", async ({ browser }, testInfo) => {
  test.skip(testInfo.project.name === "phone", "the phone menu has no Open on phone (the phone is the target)");
  const hasAddress = Object.values(networkInterfaces()).some((l) => (l ?? []).some((i) => i.family === "IPv4" && !i.internal));
  test.skip(!hasAddress, "this machine has no LAN or Tailscale address");
  const app = await openApp(browser, testInfo);
  try {
    const { page } = app;
    await menu(page).click();
    await page.getByRole("menuitem", { name: "Open on phone" }).click();
    await expect(page.getByRole("dialog", { name: "Open on phone" })).toBeVisible();
    await expect(page.getByTestId("open-on-phone-qr").locator("svg")).toBeVisible();
    const text = (await page.getByTestId("open-on-phone-url").textContent()) ?? "";
    const u = new URL(text.trim());
    expect(u.searchParams.get("token")).toBe(app.token);
    expect(u.hostname).not.toBe("127.0.0.1");
    expect(u.port).toBe(String(app.port));
    await expect(page.getByText("Link has a token. Keep private.")).toBeVisible();
  } finally {
    await app.close();
  }
});

// ---- handover ---------------------------------------------------------------------------------------------------

test("handover: a follower works through the host, takes over on the same port, the tab reconnects, the share shows stopped", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const tmp = mkdtempSync(join(tmpdir(), "cw-m6-ho-"));
  const port = await freePort();
  const env = { ...tsEnv(tmp, "ok"), CW_PORT: String(port) };
  const host = await connect({ env });
  const ctx = await browser.newContext({ ...testInfo.project.use, hasTouch: true });
  let follower: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    const { url } = await host.call("open_canvas");
    expect(new URL(url).port).toBe(String(port));
    const el = await addButton(host.call);

    // a second cw on the same data dir is a follower; its tools run on the host
    follower = await connect({ home: host.home, env });
    const f = follower;
    // every process has its own session: the follower opens the canvas too (same host, same port)
    expect(new URL((await f.call("open_canvas")).url).port).toBe(String(port));
    const seen = await f.call("read_canvas", { format: "elements" });
    expect(seen.elements.map((e: Json) => e.id)).toContain(el.id);
    const added = await f.call("edit_elements", {
      screen: seen.screen,
      base: seen.base,
      summary: "Follower adds a label",
      ops: [{ op: "add", type: "btn", x: 40, y: 120, w: 140, h: 44, props: { label: "From follower" } }],
    });
    expect(added.rejected).toEqual([]);
    expect((await host.call("read_canvas", { format: "elements" })).elements).toHaveLength(2);

    // a tab with a live public link
    const page = await ctx.newPage();
    await page.goto(url);
    await fillPrompt(page, "Ana");
    await expect(art(page)).toBeVisible();
    await expect(chip(page)).toHaveText(/synced/i);
    await openShare(page);
    await page.getByTestId("share-start").click();
    await expect(page.getByTestId("share-url")).toBeVisible();
    const funnelPid = Number(readFileSync(join(tmp, "ts.pid"), "utf8"));
    expect(alive(funnelPid)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Public link" })).toBeHidden();

    // the host goes away (stdin closed)
    await host.client.close();
    await expect.poll(() => alive(funnelPid), { timeout: 20_000 }).toBe(false);

    // the follower is the host now: same port, same data
    await expect
      .poll(async () => {
        const r = await callRaw(f.client, "open_canvas");
        if (r.isError) return r.text;
        return new URL((JSON.parse(r.text) as Json).url).port;
      }, { timeout: 30_000 })
      .toBe(String(port));
    const now = await f.call("read_canvas", { format: "elements" });
    expect(now.elements).toHaveLength(2);
    expect(now.elements.map((e: Json) => e.id)).toContain(el.id);

    // the open tab reconnects by itself and still shows the data
    await expect(chip(page)).toHaveText(/synced/i, { timeout: 30_000 });
    await expect(art(page)).toBeVisible();
    expect(existsSync(join(host.home, "host.lock"))).toBe(true);

    // the link did not survive the handover (D61)
    await openShare(page);
    await expect(page.getByTestId("share-status")).toContainText("Public link stopped");
    await expect(page.getByTestId("share-start")).toBeVisible();
    await expect(page.getByTestId("share-url")).toHaveCount(0);
  } finally {
    await ctx.close();
    await host.client.close().catch(() => undefined);
    await follower?.client.close().catch(() => undefined);
  }
});
