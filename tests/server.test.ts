import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import { createContext } from "../src/mcp/server.js";
import { editElements } from "../src/mcp/tools/edit-elements.js";
import { openCanvas } from "../src/mcp/tools/open-canvas.js";
import { readCanvas } from "../src/mcp/tools/read-canvas.js";
import { getVariantElements, listElements } from "../src/model/doc.js";
import { resolvePort, listenOnFreePort } from "../src/server/port.js";
import { DocHost } from "../src/server/host.js";

let webRoot: string;
const cleanup: Array<() => Promise<void> | void> = [];

beforeAll(() => {
  process.env.CW_NO_OPEN = "1";
  webRoot = mkdtempSync(join(tmpdir(), "cw-web-"));
  mkdirSync(join(webRoot, "assets"));
  mkdirSync(join(webRoot, "iw"));
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>cw</title>");
  writeFileSync(join(webRoot, "assets", "app.js"), "console.log(1)");
  writeFileSync(join(webRoot, "iw", "wf.wasm"), "\0asm");
});

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

afterAll(() => {
  rmSync(webRoot, { recursive: true, force: true });
});

async function startedHost(): Promise<{ host: DocHost; port: number; token: string }> {
  const host = new DocHost({ port: 0, webRoot });
  host.ensureDoc("default");
  const http = await host.ensureServer();
  cleanup.push(() => host.close());
  return { host, port: http.port, token: http.token };
}

function rawGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      let body = "";
      res.on("data", (c) => (body += String(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** Outcome of a WebSocket attempt: "open", or the HTTP status of the refusal. */
function tryWs(url: string): Promise<number | "open"> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    ws.on("open", () => {
      ws.close();
      resolve("open");
    });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      res.resume();
    });
    ws.on("error", () => undefined);
  });
}

describe("HTTP token (D60, contract)", () => {
  it("answers 403 without or with a wrong token", async () => {
    const { port, token } = await startedHost();
    expect((await rawGet(port, "/")).status).toBe(403);
    expect((await rawGet(port, "/?doc=default")).status).toBe(403);
    expect((await rawGet(port, "/?doc=default&token=nope")).status).toBe(403);
    expect((await rawGet(port, `/?token=${token}x`)).status).toBe(403);
    expect((await rawGet(port, "/some/path")).status).toBe(403);
  });

  it("serves index.html with the token, also for unknown paths", async () => {
    const { port, token } = await startedHost();
    const root = await rawGet(port, `/?doc=default&token=${token}`);
    expect(root.status).toBe(200);
    expect(root.body).toContain("<title>cw</title>");
    const unknown = await rawGet(port, `/screens/1?token=${token}`);
    expect(unknown.status).toBe(200);
    expect(unknown.body).toContain("<title>cw</title>");
  });

  it("serves /assets/ and /iw/ without a token; a missing asset is 404, not index.html", async () => {
    const { port } = await startedHost();
    const js = await rawGet(port, "/assets/app.js");
    expect(js.status).toBe(200);
    expect(js.body).toBe("console.log(1)");
    expect((await rawGet(port, "/iw/wf.wasm")).status).toBe(200);
    expect((await rawGet(port, "/assets/missing.js")).status).toBe(404);
  });

  it("does not serve a file through an encoded .. under /assets/ without a token", async () => {
    const { port, token } = await startedHost();
    for (const p of ["/assets/..%2findex.html", "/assets/..%2Findex.html", "/assets/%2e%2e%2findex.html", "/iw/..%2findex.html", "/assets/..%2f..%2f..%2fpackage.json"]) {
      const r = await rawGet(port, p);
      expect(r.status, p).toBe(403);
      expect(r.body, p).not.toContain("<title>cw</title>");
    }
    // an encoded slash that stays inside /assets/ is still a public asset
    expect((await rawGet(port, "/assets%2Fapp.js")).body).toBe("console.log(1)");
    // with the token it is just the app
    expect((await rawGet(port, `/assets/..%2findex.html?token=${token}`)).status).toBe(200);
  });

  it("does not leave the web root", async () => {
    const { port, token } = await startedHost();
    // the URL parser folds the dots away: the path is /package.json, which is not a public asset
    const r = await rawGet(port, "/assets/%2e%2e/%2e%2e/package.json");
    expect(r.status).toBe(403);
    // with a token it is just an unknown path: index.html, never a file outside the web root
    const t = await rawGet(port, `/assets/%2e%2e/%2e%2e/package.json?token=${token}`);
    expect(t.body).toContain("<title>cw</title>");
    expect(t.body).not.toContain("collaborative-wireframe");
  });
});

describe("WebSocket token and doc", () => {
  it("refuses a missing or wrong token and an unknown doc", async () => {
    const { port, token } = await startedHost();
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/default`)).toBe(403);
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/default?token=nope`)).toBe(403);
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/other?token=${token}`)).toBe(404);
    expect(await tryWs(`ws://127.0.0.1:${port}/elsewhere?token=${token}`)).toBe(404);
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/default?token=${token}`)).toBe("open");
  });
});

describe("port (D60)", () => {
  it("falls back to the next free port when the preferred one is taken", async () => {
    const blocker = createServer();
    const taken = await listenOnFreePort(blocker, "127.0.0.1", 0);
    cleanup.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const host = new DocHost({ port: taken, webRoot });
    cleanup.push(() => host.close());
    const http = await host.ensureServer();
    expect(http.port).toBeGreaterThan(taken);
    expect(http.host).toBe("0.0.0.0");
  });

  it("uses the preferred port when it is free", async () => {
    const probe = createServer();
    const free = await listenOnFreePort(probe, "127.0.0.1", 0);
    await new Promise<void>((r) => probe.close(() => r()));
    const host = new DocHost({ port: free, webRoot });
    cleanup.push(() => host.close());
    expect((await host.ensureServer()).port).toBe(free);
  });

  it("resolves the flag before CW_PORT before the default", () => {
    expect(resolvePort(undefined, {})).toBe(7357);
    expect(resolvePort(undefined, { CW_PORT: "8123" })).toBe(8123);
    expect(resolvePort("9000", { CW_PORT: "8123" })).toBe(9000);
    expect(() => resolvePort("abc", {})).toThrow(/invalid port/);
  });
});

describe("y-websocket client against the host", () => {
  it("syncs an edit made via edit_elements and sends edits back", async () => {
    const ctx = createContext({ port: 0, webRoot });
    cleanup.push(() => ctx.host.close());
    const opened = await openCanvas(ctx, {});
    expect(opened.doc).toBe("default");
    const url = new URL(opened.url);
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.searchParams.get("doc")).toBe("default");
    const token = url.searchParams.get("token")!;

    const clientDoc = new Y.Doc();
    const provider = new WebsocketProvider(`ws://127.0.0.1:${url.port}/sync`, "default", clientDoc, {
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      params: { token },
      disableBc: true,
    });
    cleanup.push(() => provider.destroy());
    await new Promise<void>((resolve) => provider.once("sync", () => resolve()));

    const screens = clientDoc.getMap<Y.Map<unknown>>("screens");
    expect(screens.size).toBe(1);
    const screenId = [...screens.keys()][0]!;
    const clientElements = () =>
      getVariantElements(((screens.get(screenId)!.get("variants") as Y.Map<Y.Map<unknown>>).get("main"))!);

    const res = editElements(ctx, {
      screen: screenId,
      base: 0,
      summary: "add a button",
      ops: [{ op: "add", type: "btn", x: 20, y: 20, w: 120, h: 44, props: { label: "Go" } }],
    });
    expect(res.rejected).toEqual([]);
    const id = res.newIds[0]!.split("/")[2]!;
    await expectEventually(() => clientElements().has(id));
    expect(listElements(clientElements())[0]).toMatchObject({ type: "btn", x: 20, y: 20, props: { label: "Go" } });

    // a browser edit reaches the host doc and shows up in read_canvas
    clientDoc.transact(() => clientElements().get(id)!.set("x", 40));
    await expectEventually(() => readCanvas(ctx, {}).elements[0]?.rect.x === 40);
    expect(readCanvas(ctx, {}).text).toContain("btn 40 20 160 64 Go");
  });

  it("shows the LLM awareness state after an edit and stamps a socket edit with the user id", async () => {
    const ctx = createContext({ port: 0, webRoot });
    cleanup.push(() => ctx.host.close());
    const opened = await openCanvas(ctx, {});
    const url = new URL(opened.url);
    const clientDoc = new Y.Doc();
    const provider = new WebsocketProvider(`ws://127.0.0.1:${url.port}/sync`, "default", clientDoc, {
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      params: { token: url.searchParams.get("token")! },
      disableBc: true,
    });
    cleanup.push(() => provider.destroy());
    await new Promise<void>((resolve) => provider.once("sync", () => resolve()));
    const llmState = () =>
      [...provider.awareness.getStates().values()].find((s) => (s as { user?: { kind?: string } }).user?.kind === "llm") as
        | Record<string, unknown>
        | undefined;
    // the state set by open_canvas is part of the initial awareness send
    await expectEventually(() => llmState() !== undefined);

    provider.awareness.setLocalState({
      user: { id: "u-ana", name: "Ana", color: "#2563eb", kind: "human" },
      screen: "",
      variant: "main",
      selection: [],
      cursor: null,
      dragging: null,
    });
    const screenId = [...clientDoc.getMap<Y.Map<unknown>>("screens").keys()][0]!;
    const res = editElements(ctx, {
      screen: screenId,
      base: 0,
      summary: "add",
      ops: [{ op: "add", type: "btn", x: 20, y: 20, w: 120, h: 44, props: { label: "Go" } }],
    });
    const id = res.newIds[0]!.split("/")[2]!;
    await expectEventually(() => (llmState()?.selection as string[] | undefined)?.[0] === id);
    expect(llmState()).toMatchObject({
      user: { id: "llm", name: "Claude", color: "#c2410c", kind: "llm" },
      screen: screenId,
      variant: "main",
      selection: [id],
      cursor: null,
      dragging: null,
    });
    expect(typeof llmState()!.activeAt).toBe("number");

    // an edit over the socket is stamped with the user id from that socket's awareness
    await expectEventually(() => ctx.host.get("default")!.online().some((o) => o.state.user.id === "u-ana"));
    const els = getVariantElements((clientDoc.getMap<Y.Map<unknown>>("screens").get(screenId)!.get("variants") as Y.Map<Y.Map<unknown>>).get("main")!);
    await expectEventually(() => els.has(id));
    clientDoc.transact(() => els.get(id)!.set("x", 77));
    await expectEventually(() => ctx.host.get("default")!.elementEdit(screenId, "main", id)?.author === "u-ana");
    expect(ctx.host.get("default")!.elementEdit(screenId, "main", id)).toMatchObject({ kind: "update", author: "u-ana" });
    expect(ctx.host.get("default")!.lastHuman()?.state.user.id).toBe("u-ana");
    // a stale LLM edit is rejected and names her
    const stale = editElements(ctx, { screen: screenId, base: res.base, summary: "stale", ops: [{ op: "update", id, set: { x: 5 } }] });
    expect(stale.rejected[0]).toMatchObject({ editedBy: "u-ana", current: { x: 77 } });
  });
});

describe("all interfaces (D64)", () => {
  it("binds 0.0.0.0 by default, keeps 127.0.0.1 for url() and lists one LAN url per non-internal IPv4", async () => {
    const host = new DocHost({ port: 0, webRoot });
    host.ensureDoc("default");
    const http = await host.ensureServer();
    cleanup.push(() => host.close());
    expect(http.host).toBe("0.0.0.0");
    expect(host.url("default")).toBe(`http://127.0.0.1:${http.port}/?doc=default&token=${http.token}`);
    const expected = Object.values(networkInterfaces())
      .flatMap((l) => l ?? [])
      .filter((i) => i.family === "IPv4" && !i.internal)
      .map((i) => `http://${i.address}:${http.port}/?doc=default&token=${http.token}`);
    expect(host.lanUrls("default")).toEqual(expected);
    for (const u of host.lanUrls("default")) expect(u).toMatch(/^http:\/\/\d+\.\d+\.\d+\.\d+:\d+\/\?doc=default&token=[\w-]+$/);
    // the token is still required on every interface
    expect((await rawGet(http.port, "/")).status).toBe(403);
  });

  it("a loopback bindHost has no LAN urls", async () => {
    const host = new DocHost({ port: 0, webRoot, bindHost: "127.0.0.1" });
    host.ensureDoc("default");
    const http = await host.ensureServer();
    cleanup.push(() => host.close());
    expect(http.host).toBe("127.0.0.1");
    expect(host.lanUrls("default")).toEqual([]);
    expect(host.url("default")).toContain("http://127.0.0.1:");
  });
});

async function expectEventually(fn: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  expect(fn()).toBe(true);
}
