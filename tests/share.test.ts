import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import { DocHost } from "../src/server/host.js";
import { listNet } from "../src/server/share.js";
import { MAX_BUFFERED, MAX_BUFFERED_VIEWER, SyncDoc } from "../src/server/sync.js";
import { funnelGuardPath, parseStatus, readFunnelOutput } from "../src/server/tailscale.js";

const FAKE = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-tailscale.mjs");
const ENV_KEYS = ["CW_TAILSCALE", "FAKE_TS_MODE", "FAKE_TS_LOG", "FAKE_TS_PIDFILE", "CW_SHARE_TIMEOUT_MS", "CW_SHARE_START_TIMEOUT_MS"];

let dir: string;
let webRoot: string;
const cleanup: Array<() => Promise<void> | void> = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "cw-share-"));
  webRoot = join(dir, "web");
  mkdirSync(join(webRoot, "assets"), { recursive: true });
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><title>cw</title>");
  writeFileSync(join(webRoot, "assets", "app.js"), "console.log(1)");
});

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
  for (const k of ENV_KEYS) delete process.env[k];
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A host whose Share talks to the fake tailscale in `mode`. */
async function mkHost(mode = "ok", env: Record<string, string> = {}, opts: { cameFromHandover?: boolean } = {}): Promise<{ host: DocHost; port: number; token: string; pidfile: string; log: string }> {
  const pidfile = join(dir, `pid-${Math.random().toString(36).slice(2)}`);
  const log = join(dir, `log-${Math.random().toString(36).slice(2)}`);
  process.env.CW_TAILSCALE = FAKE;
  process.env.FAKE_TS_MODE = mode;
  process.env.FAKE_TS_PIDFILE = pidfile;
  process.env.FAKE_TS_LOG = log;
  Object.assign(process.env, env);
  const host = new DocHost({ port: 0, webRoot, bindHost: "127.0.0.1", ...opts });
  host.ensureDoc("default");
  host.ensureDoc("other");
  const http = await host.ensureServer();
  cleanup.push(() => host.close());
  return { host, port: http.port, token: http.token, pidfile, log };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function get(port: number, path: string, method = "GET"): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((res, rej) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method }, (r) => {
      let body = "";
      r.on("data", (c) => (body += String(c)));
      r.on("end", () => res({ status: r.statusCode ?? 0, body, headers: r.headers }));
    });
    req.on("error", rej);
    req.end();
  });
}

function tryWs(url: string): Promise<number | "open"> {
  return new Promise((res) => {
    const ws = new WebSocket(url);
    ws.on("open", () => {
      ws.close();
      res("open");
    });
    ws.on("unexpected-response", (_r, r) => {
      res(r.statusCode ?? 0);
      r.resume();
    });
    ws.on("error", () => undefined);
  });
}

function shareToken(url: string | undefined): string {
  return new URL(url!).searchParams.get("token")!;
}

function connectViewer(port: number, token: string, doc = "default"): { doc: Y.Doc; provider: WebsocketProvider } {
  const d = new Y.Doc();
  const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/sync`, doc, d, {
    WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
    params: { token },
    disableBc: true,
  });
  cleanup.push(() => provider.destroy());
  return { doc: d, provider };
}

describe("tailscale output parsing", () => {
  it("reads the status json", () => {
    expect(parseStatus(JSON.stringify({ BackendState: "Running", Self: { DNSName: "Box.tail-1.ts.net." } }))).toEqual({ ok: true, dnsName: "box.tail-1.ts.net" });
    const out = parseStatus(JSON.stringify({ BackendState: "NeedsLogin", Self: { DNSName: "" } }));
    expect(out).toMatchObject({ ok: false, reason: "not-logged-in" });
    expect(parseStatus(JSON.stringify({ BackendState: "Stopped" }))).toMatchObject({ ok: false, reason: "not-logged-in" });
    expect(parseStatus(JSON.stringify({ BackendState: "Running", Self: { DNSName: "box.local." } }))).toMatchObject({ ok: false, reason: "failed" });
    expect(parseStatus("Tailscale is stopped.\n")).toMatchObject({ ok: false, reason: "not-logged-in" });
    expect(parseStatus("garbage", "boom")).toMatchObject({ ok: false, reason: "failed" });
  });

  it("finds the public URL and the not-enabled hint in funnel output", () => {
    expect(readFunnelOutput("Available on the internet:\n\nhttps://box.tail-1.ts.net/\n|-- / proxy http://127.0.0.1:1")).toEqual({ kind: "ready", host: "box.tail-1.ts.net" });
    expect(readFunnelOutput("\u001b[1mhttps://box.tail-1.ts.net:8443\u001b[0m")).toEqual({ kind: "ready", host: "box.tail-1.ts.net" });
    expect(readFunnelOutput("Funnel is not enabled on your tailnet.\nTo enable, visit:\n https://login.tailscale.com/f/funnel?node=n1")).toEqual({
      kind: "not-allowed",
      link: "https://login.tailscale.com/f/funnel?node=n1",
    });
    expect(readFunnelOutput("Serve is not enabled on your tailnet.")).toEqual({ kind: "not-allowed" });
    expect(readFunnelOutput("Setting up...")).toEqual({ kind: "none" });
  });
});

describe("share start and stop", () => {
  it("starts through the fake, gives a view-only link, and stop kills the child and the listener", async () => {
    const { host, pidfile, log } = await mkHost("ok");
    expect(host.share.status()).toEqual({ state: "off" });
    const status = await host.share.start("default");
    expect(status.state).toBe("live");
    const url = new URL(status.url!);
    expect(url.origin).toBe("https://cw-test.example.ts.net");
    expect(url.searchParams.get("doc")).toBe("default");
    expect(url.searchParams.get("view")).toBe("1");
    expect(shareToken(status.url)).toHaveLength(32);
    expect(status.expiresAt!).toBeGreaterThan(Date.now() + 3_000_000);

    // argv: no shell, the funnel points at the loopback listener
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    expect(calls[0]).toEqual(["status", "--json"]);
    expect(calls[1]).toEqual(["funnel", "--https=443", `http://127.0.0.1:${host.share.publicPort}`]);

    const pid = Number(readFileSync(pidfile, "utf8"));
    const port = host.share.publicPort!;
    expect(alive(pid)).toBe(true);
    const viewer = connectViewer(port, shareToken(status.url));
    await vi.waitFor(() => expect(viewer.provider.synced).toBe(true));

    const stopped = await host.share.stop();
    expect(stopped).toEqual({ state: "off", stopped: "user" });
    expect(alive(pid)).toBe(false);
    await vi.waitFor(() => expect(viewer.provider.wsconnected).toBe(false));
    await expect(get(port, "/")).rejects.toThrow();
    expect(host.share.token).toBeUndefined();
  });

  it("starting twice with the same doc is one link; another doc is refused", async () => {
    const { host } = await mkHost("ok");
    const [a, b] = await Promise.all([host.share.start("default"), host.share.start("default")]);
    expect(a.url).toBe(b.url);
    await expect(host.share.start("other")).rejects.toMatchObject({ status: 409 });
    await host.share.stop();
    await expect(host.share.start("nope")).rejects.toMatchObject({ status: 404 });
  });

  it("is a fresh token on every start", async () => {
    const { host } = await mkHost("ok");
    const one = shareToken((await host.share.start("default")).url);
    await host.share.stop();
    const two = shareToken((await host.share.start("default")).url);
    expect(one).not.toBe(two);
  });

  it("not installed", async () => {
    const { host } = await mkHost("ok");
    process.env.CW_TAILSCALE = join(dir, "no-such-tailscale");
    const s = await host.share.start("default");
    expect(s).toMatchObject({ state: "error", reason: "not-installed" });
    expect(host.share.publicPort).toBeUndefined();
    // the failure does not block the next try
    process.env.CW_TAILSCALE = FAKE;
    expect((await host.share.start("default")).state).toBe("live");
  });

  it("not logged in", async () => {
    const { host } = await mkHost("logged-out");
    expect(await host.share.start("default")).toMatchObject({ state: "error", reason: "not-logged-in" });
    expect(host.share.publicPort).toBeUndefined();
  });

  it("funnel not allowed gives the enable link", async () => {
    const { host } = await mkHost("not-allowed");
    const s = await host.share.start("default");
    expect(s).toMatchObject({ state: "error", reason: "not-allowed", link: "https://login.tailscale.com/f/funnel?node=nFAKE123" });
    expect(host.share.publicPort).toBeUndefined();
  });

  it("funnel exits before it is ready", async () => {
    const { host } = await mkHost("exit");
    const s = await host.share.start("default");
    expect(s).toMatchObject({ state: "error", reason: "failed", message: "fake: something went wrong" });
    expect(host.share.publicPort).toBeUndefined();
  });

  it("funnel that never answers ends by the start timeout and the child is killed", async () => {
    const { host, pidfile } = await mkHost("hang", { CW_SHARE_START_TIMEOUT_MS: "400" });
    const s = await host.share.start("default");
    expect(s).toMatchObject({ state: "error", reason: "failed" });
    expect(s.message).toMatch(/in time/);
    expect(alive(Number(readFileSync(pidfile, "utf8")))).toBe(false);
    expect(host.share.publicPort).toBeUndefined();
  });

  it("stop while starting cancels the start", async () => {
    const { host, pidfile } = await mkHost("hang", { CW_SHARE_START_TIMEOUT_MS: "5000" });
    const starting = host.share.start("default");
    await vi.waitFor(() => expect(host.share.publicPort).toBeDefined());
    await vi.waitFor(() => expect(() => readFileSync(pidfile, "utf8")).not.toThrow());
    await host.share.stop();
    await starting;
    expect(host.share.status()).toEqual({ state: "off", stopped: "user" });
    expect(alive(Number(readFileSync(pidfile, "utf8")))).toBe(false);
  });
});

describe("timeout", () => {
  it("stops after the timeout (D59)", async () => {
    const { host, pidfile } = await mkHost("ok", { CW_SHARE_TIMEOUT_MS: "400" });
    await host.share.start("default");
    const pid = Number(readFileSync(pidfile, "utf8"));
    await vi.waitFor(() => expect(host.share.status()).toEqual({ state: "off", stopped: "timeout" }), { timeout: 3000 });
    expect(alive(pid)).toBe(false);
  });

  it("an edit of the doc resets it (D99)", async () => {
    const { host } = await mkHost("ok", { CW_SHARE_TIMEOUT_MS: "600" });
    const s = await host.share.start("default");
    const first = s.expiresAt!;
    await new Promise((r) => setTimeout(r, 200));
    host.get("default")!.ydoc.getMap("probe").set("edit", 1);
    const afterEdit = host.share.status().expiresAt!;
    expect(afterEdit).toBeGreaterThan(first + 100);
    // still live well past the first deadline, then gone without activity
    await new Promise((r) => setTimeout(r, 450));
    expect(host.share.status().state).toBe("live");
    await vi.waitFor(() => expect(host.share.status().stopped).toBe("timeout"), { timeout: 3000 });
  });
});

/** A sync step 1 frame carrying the empty state vector. */
const STEP1 = new Uint8Array([0, 0, 1, 0]);

function rawViewer(port: number, token: string): { ws: WebSocket; step2: () => number; closed: () => number | undefined } {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/sync/default?token=${token}`);
  let step2 = 0;
  let closed: number | undefined;
  ws.on("message", (d: Buffer) => {
    if (d[0] === 0 && d[1] === 1) step2++;
  });
  ws.on("close", (code) => {
    closed = code;
  });
  ws.on("error", () => undefined);
  cleanup.push(() => ws.terminate());
  return { ws, step2: () => step2, closed: () => closed };
}

describe("viewer activity never resets the timer (D99)", () => {
  it("page loads, upgrades and viewer messages leave the expiry alone; only an edit moves it", async () => {
    const { host, token: main } = await mkHost("ok", { CW_SHARE_TIMEOUT_MS: "1000" });
    const s = await host.share.start("default");
    const token = shareToken(s.url);
    const port = host.share.publicPort!;
    const first = host.share.status().expiresAt!;
    await new Promise((r) => setTimeout(r, 250));
    await get(port, "/");
    await get(port, `/?doc=default&token=${main}`);
    await get(port, "/?doc=default&token=nope");
    await get(port, "/assets/app.js");
    await get(port, "/api/share");
    await get(port, `/?token=${token}`, "POST");
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/default`)).toBe(403);
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/default?token=${main}`)).toBe(403);
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/other?token=${token}`)).toBe(404);
    expect(host.share.status().expiresAt).toBe(first);
    // a valid page load, a valid upgrade and viewer messages (sync + awareness) do not reset it either
    await get(port, `/?doc=default&token=${token}`);
    const v = rawViewer(port, token);
    await vi.waitFor(() => expect(v.ws.readyState).toBe(WebSocket.OPEN));
    v.ws.send(STEP1);
    v.ws.send(new Uint8Array([1, 0]));
    await new Promise((r) => setTimeout(r, 100));
    expect(host.share.status().expiresAt).toBe(first);
    host.get("default")!.ydoc.getMap("probe").set("edit", 1);
    expect(host.share.status().expiresAt!).toBeGreaterThan(first + 150);
  });

  it("and a viewer (page loads, open socket, messages) alone lets the link time out", async () => {
    const { host } = await mkHost("ok", { CW_SHARE_TIMEOUT_MS: "500" });
    await host.share.start("default");
    const port = host.share.publicPort!;
    const token = shareToken(host.share.status().url);
    const v = rawViewer(port, token);
    const t = setInterval(() => {
      void get(port, `/?doc=default&token=${token}`).catch(() => undefined);
      if (v.ws.readyState === WebSocket.OPEN) v.ws.send(STEP1);
    }, 50);
    try {
      await vi.waitFor(() => expect(host.share.status().stopped).toBe("timeout"), { timeout: 4000 });
    } finally {
      clearInterval(t);
    }
  });
});

describe("viewer limits (finding 3)", () => {
  it("answers one step 1 per 2 s on a viewer socket, an editor socket is not limited", async () => {
    const { host } = await mkHost("ok");
    const s = await host.share.start("default");
    host.get("default")!.ydoc.getMap("probe").set("x", 1);
    const v = rawViewer(host.share.publicPort!, shareToken(s.url));
    await vi.waitFor(() => expect(v.ws.readyState).toBe(WebSocket.OPEN));
    for (let i = 0; i < 20; i++) v.ws.send(STEP1);
    await new Promise((r) => setTimeout(r, 400));
    expect(v.step2()).toBe(1);

    const editor = new WebSocket(`ws://127.0.0.1:${host.running!.port}/sync/default?token=${host.running!.token}`);
    let got = 0;
    editor.on("message", (d: Buffer) => {
      if (d[0] === 0 && d[1] === 1) got++;
    });
    cleanup.push(() => editor.terminate());
    await new Promise<void>((r) => editor.on("open", () => r()));
    for (let i = 0; i < 5; i++) editor.send(STEP1);
    await vi.waitFor(() => expect(got).toBe(5));
  });

  it("closes a viewer that sends more than 64 KiB in one message", async () => {
    const { host } = await mkHost("ok");
    const s = await host.share.start("default");
    const v = rawViewer(host.share.publicPort!, shareToken(s.url));
    await vi.waitFor(() => expect(v.ws.readyState).toBe(WebSocket.OPEN));
    v.ws.send(new Uint8Array(65 * 1024));
    await vi.waitFor(() => expect(v.closed()).toBe(1009));
  });

  it("allows 50 viewers and closes the 51st with 1013", async () => {
    const { host } = await mkHost("ok");
    const s = await host.share.start("default");
    const port = host.share.publicPort!;
    const token = shareToken(s.url);
    const open = Array.from({ length: 50 }, () => rawViewer(port, token));
    await vi.waitFor(() => expect(open.every((v) => v.ws.readyState === WebSocket.OPEN)).toBe(true), { timeout: 5000 });
    const extra = rawViewer(port, token);
    await vi.waitFor(() => expect(extra.closed()).toBe(1013));
    expect(open.every((v) => v.ws.readyState === WebSocket.OPEN)).toBe(true);
    expect(host.share.viewers).toBe(50);
  });

  it("closes a viewer socket with more than 2 MiB unsent, an editor socket only above 16 MiB", () => {
    const mk = () =>
      Object.assign(new EventEmitter(), {
        readyState: 1,
        bufferedAmount: 0,
        binaryType: "",
        terminated: false,
        send(_m: unknown, cb?: (e?: Error) => void) {
          cb?.();
        },
        ping() {},
        close() {},
        terminate() {
          this.terminated = true;
        },
      });
    const doc = new SyncDoc(new Y.Doc());
    const viewer = mk();
    const editor = mk();
    doc.connect(viewer as never, undefined, { readOnly: true });
    doc.connect(editor as never);
    viewer.bufferedAmount = MAX_BUFFERED_VIEWER + 1;
    editor.bufferedAmount = MAX_BUFFERED_VIEWER + 1;
    doc.ydoc.getMap("m").set("a", 1);
    expect(viewer.terminated).toBe(true);
    expect(editor.terminated).toBe(false);
    expect(MAX_BUFFERED_VIEWER).toBe(2 * 1024 * 1024);
    doc.destroy();
  });

  it("closes any socket with more than 16 MiB unsent", () => {
    const doc = new SyncDoc(new Y.Doc());
    const fake = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      binaryType: "",
      sent: 0,
      closed: false,
      terminated: false,
      send(_m: unknown, cb?: (e?: Error) => void) {
        this.sent++;
        cb?.();
      },
      ping() {},
      close() {
        this.closed = true;
      },
      terminate() {
        this.terminated = true;
      },
    });
    doc.connect(fake as never);
    expect(fake.sent).toBe(1); // step 1
    expect(doc.conns.size).toBe(1);
    fake.bufferedAmount = MAX_BUFFERED + 1;
    doc.ydoc.getMap("m").set("a", 1);
    expect(fake.terminated).toBe(true);
    expect(doc.conns.size).toBe(0);
    doc.destroy();
  });
});

describe("funnel guard (finding 2)", () => {
  const SPAWN_PARENT = `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, [process.env.GUARD, process.execPath, process.env.FAKE, "funnel", "--https=443", "http://127.0.0.1:1"], { stdio: ["pipe", "ignore", "ignore"] });
    setInterval(() => {}, 1000);
  `;

  it("the fake funnel is gone within seconds after its parent is SIGKILLed", async () => {
    const pidfile = join(dir, `guard-pid-${Math.random().toString(36).slice(2)}`);
    const parent = spawn(process.execPath, ["-e", SPAWN_PARENT], {
      stdio: "ignore",
      env: { ...process.env, GUARD: funnelGuardPath(), FAKE, FAKE_TS_MODE: "ok", FAKE_TS_PIDFILE: pidfile },
    });
    cleanup.push(() => void parent.kill("SIGKILL"));
    await vi.waitFor(() => expect(alive(Number(readFileSync(pidfile, "utf8")))).toBe(true), { timeout: 5000 });
    const funnel = Number(readFileSync(pidfile, "utf8"));
    parent.kill("SIGKILL");
    await vi.waitFor(() => expect(alive(funnel)).toBe(false), { timeout: 6000 });
  });

  it("relays output, exits with the child, and SIGTERM on the guard stops the child", async () => {
    const pidfile = join(dir, `guard-pid-${Math.random().toString(36).slice(2)}`);
    const env = { ...process.env, FAKE_TS_MODE: "ok", FAKE_TS_PIDFILE: pidfile };
    const g = spawn(process.execPath, [funnelGuardPath(), process.execPath, FAKE, "funnel", "http://127.0.0.1:1"], { stdio: ["pipe", "pipe", "pipe"], env });
    cleanup.push(() => void g.kill("SIGKILL"));
    let out = "";
    g.stdout.on("data", (d) => (out += String(d)));
    await vi.waitFor(() => expect(out).toContain("https://cw-test.example.ts.net"), { timeout: 5000 });
    const funnel = Number(readFileSync(pidfile, "utf8"));
    const exited = new Promise<number | null>((r) => g.on("exit", (code) => r(code)));
    g.kill("SIGHUP");
    expect(await exited).toBe(0);
    expect(alive(funnel)).toBe(false);

    const bad = spawn(process.execPath, [funnelGuardPath(), process.execPath, FAKE, "funnel"], { stdio: ["pipe", "pipe", "pipe"], env: { ...env, FAKE_TS_MODE: "exit" } });
    cleanup.push(() => void bad.kill("SIGKILL"));
    let err = "";
    bad.stderr.on("data", (d) => (err += String(d)));
    expect(await new Promise<number | null>((r) => bad.on("exit", (code) => r(code)))).toBe(1);
    expect(err).toContain("fake: something went wrong");
  });
});

describe("what the public listener exposes", () => {
  it("binds loopback only and serves the app for the share token only", async () => {
    const { host, token: main } = await mkHost("ok");
    const s = await host.share.start("default");
    const token = shareToken(s.url);
    const port = host.share.publicPort!;
    expect(host.share.publicAddress).toBe("127.0.0.1");

    const ok = await get(port, `/?doc=default&token=${token}&view=1`);
    expect(ok.status).toBe(200);
    expect(ok.body).toContain("<title>cw</title>");
    expect(ok.headers["referrer-policy"]).toBe("no-referrer");
    expect(ok.headers["x-content-type-options"]).toBe("nosniff");
    expect(ok.headers["cache-control"]).toBe("no-store");

    expect((await get(port, `/?doc=default&token=${main}`)).status).toBe(403);
    expect((await get(port, "/?doc=default")).status).toBe(403);
    expect((await get(port, `/?doc=default&token=${token}x`)).status).toBe(403);
    expect((await get(port, "/assets/app.js")).status).toBe(200);
    expect((await get(port, "/assets/missing.js")).status).toBe(404);
    expect((await get(port, "/assets/..%2f..%2fetc%2fpasswd")).status).toBeGreaterThanOrEqual(403);
    for (const p of ["/api/share", "/api/net", "/api/docs/default/export?format=wf", "/rpc", "/ctl", "/host.json", "/index.html"]) {
      const r = await get(port, `${p}${p.includes("?") ? "&" : "?"}token=${token}`);
      expect(r.status, p).toBe(404);
      const m = await get(port, `${p}${p.includes("?") ? "&" : "?"}token=${main}`);
      expect(m.status, p).toBe(404);
    }
    expect((await get(port, `/?token=${token}`, "POST")).status).toBe(405);
  });

  it("the share token is refused on the main listener, and the main one carries the same headers", async () => {
    const { host, port: mainPort, token: main } = await mkHost("ok");
    const s = await host.share.start("default");
    const token = shareToken(s.url);
    expect((await get(mainPort, `/?doc=default&token=${token}`)).status).toBe(403);
    expect((await get(mainPort, `/api/share?token=${token}`)).status).toBe(403);
    expect(await tryWs(`ws://127.0.0.1:${mainPort}/sync/default?token=${token}`)).toBe(403);
    const page = await get(mainPort, `/?doc=default&token=${main}`);
    expect(page.status).toBe(200);
    expect(page.headers["referrer-policy"]).toBe("no-referrer");
    expect(page.headers["x-content-type-options"]).toBe("nosniff");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect((await get(mainPort, "/")).headers["referrer-policy"]).toBe("no-referrer");
  });

  it("websocket: only the shared doc, only the share token", async () => {
    const { host, token: main } = await mkHost("ok");
    const s = await host.share.start("default");
    const token = shareToken(s.url);
    const port = host.share.publicPort!;
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/default?token=${token}`)).toBe("open");
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/other?token=${token}`)).toBe(404);
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/default?token=${main}`)).toBe(403);
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/default`)).toBe(403);
    expect(await tryWs(`ws://127.0.0.1:${port}/ctl?token=${token}`)).toBe(404);
    expect(await tryWs(`ws://127.0.0.1:${port}/sync/..%2fother?token=${token}`)).toBe(404);
  });

  it("viewers receive updates but their writes are dropped", async () => {
    const { host } = await mkHost("ok");
    const s = await host.share.start("default");
    const hostDoc = host.get("default")!.ydoc;
    const v = connectViewer(host.share.publicPort!, shareToken(s.url));
    await vi.waitFor(() => expect(v.provider.synced).toBe(true));

    hostDoc.getMap("probe").set("fromHost", 1);
    await vi.waitFor(() => expect(v.doc.getMap("probe").get("fromHost")).toBe(1));

    v.doc.getMap("probe").set("fromViewer", 1);
    v.provider.awareness.setLocalState({ user: { id: "v", name: "Viewer" } });
    // a normal editor on the same doc proves that updates travel
    const editor = new Y.Doc();
    const p = new WebsocketProvider(`ws://127.0.0.1:${host.running!.port}/sync`, "default", editor, {
      WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      params: { token: host.running!.token },
      disableBc: true,
    });
    cleanup.push(() => p.destroy());
    await vi.waitFor(() => expect(p.synced).toBe(true));
    editor.getMap("probe").set("fromEditor", 1);
    await vi.waitFor(() => expect(hostDoc.getMap("probe").get("fromEditor")).toBe(1));
    await vi.waitFor(() => expect(v.doc.getMap("probe").get("fromEditor")).toBe(1));
    await new Promise((r) => setTimeout(r, 200));
    expect(hostDoc.getMap("probe").get("fromViewer")).toBeUndefined();
    expect(editor.getMap("probe").get("fromViewer")).toBeUndefined();
    // the viewer never shows up in presence, and sees no presence
    const states = [...host.get("default")!.sync.awareness.getStates().values()] as Array<{ user?: { id?: string } }>;
    expect(states.some((st) => st.user?.id === "v")).toBe(false);
  });
});

describe("handover (D61)", () => {
  it("a host that took over starts with the link stopped", async () => {
    const { host } = await mkHost("ok", {}, { cameFromHandover: true });
    expect(host.share.status()).toEqual({ state: "off", stopped: "handover" });
    expect((await host.share.start("default")).state).toBe("live");
  });

  it("the shutdown hooks stop the funnel before the host goes", async () => {
    const { host, pidfile } = await mkHost("ok");
    await host.share.start("default");
    const pid = Number(readFileSync(pidfile, "utf8"));
    await host.runShutdownHooks("handover");
    expect(alive(pid)).toBe(false);
    expect(host.share.status()).toEqual({ state: "off", stopped: "handover" });
  });

  it("closing the host stops the link", async () => {
    const { host, pidfile } = await mkHost("ok");
    await host.share.start("default");
    const pid = Number(readFileSync(pidfile, "utf8"));
    await host.close();
    expect(alive(pid)).toBe(false);
  });
});

describe("api", () => {
  it("needs the main token, starts, reports and stops", async () => {
    const { host, port, token } = await mkHost("ok");
    const call = async (path: string, method = "GET", body?: unknown): Promise<{ status: number; json: any }> => {
      const r = await fetch(`http://127.0.0.1:${port}${path}${path.includes("?") ? "&" : "?"}token=${token}`, {
        method,
        ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
      });
      return { status: r.status, json: await r.json().catch(() => null) };
    };
    expect((await fetch(`http://127.0.0.1:${port}/api/share`)).status).toBe(403);
    expect((await fetch(`http://127.0.0.1:${port}/api/share/start?token=bad`, { method: "POST" })).status).toBe(403);
    expect((await call("/api/share")).json).toEqual({ state: "off" });
    expect((await call("/api/share/start", "GET")).status).toBe(405);
    expect((await call("/api/share/start", "POST", {})).status).toBe(400);
    expect((await call("/api/share/start", "POST", { doc: "nope" })).status).toBe(404);
    const started = await call("/api/share/start", "POST", { doc: "default" });
    expect(started.json).toMatchObject({ state: "live", doc: "default" });
    expect((await call("/api/share")).json.url).toBe(started.json.url);
    const stopped = await call("/api/share/stop", "POST");
    expect(stopped.json).toEqual({ state: "off", stopped: "user" });
    expect(host.share.publicPort).toBeUndefined();
  });

  it("lists addresses", async () => {
    const { port, token } = await mkHost("ok");
    const r = await fetch(`http://127.0.0.1:${port}/api/net?doc=default&token=${token}`);
    const list = (await r.json()) as Array<{ kind: string; label: string; url: string }>;
    expect(list[0]).toMatchObject({ kind: "local" });
    const u = new URL(list[0]!.url);
    expect(u.searchParams.get("doc")).toBe("default");
    expect(u.searchParams.get("token")).toBe(token);
  });

  it("net list of a loopback-only server is this computer only", () => {
    const list = listNet({ host: "127.0.0.1", port: 7357, token: "t" }, undefined, "box.ts.net");
    expect(list).toEqual([{ kind: "local", label: "This computer", url: "http://127.0.0.1:7357/?token=t" }]);
  });
});
