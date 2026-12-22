import { createServer, type IncomingMessage, type Server } from "node:http";
import type { ChildProcess } from "node:child_process";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { cleanPath, defaultWebRoot, isPublicAsset, newToken, plain, refuseUpgrade, securityHeaders, serveStatic, tokenOk } from "./http.js";
import type { SyncDoc } from "./sync.js";
import { lastLine, preflight, readFunnelOutput, spawnFunnel, type TsFailure } from "./tailscale.js";

/**
 * "Share public link" (spec 2.2, D56, D59, D61). A second HTTP server on 127.0.0.1 is the only thing the
 * Tailscale Funnel points at. It knows one doc and one share token, serves the static app and a read-only
 * sync socket, and nothing else: no /api, /rpc, /ctl, no other doc, and the main token is worthless there.
 */

export type ShareState = "off" | "starting" | "live" | "error";
export type StopReason = "user" | "timeout" | "handover" | "error";

export interface ShareStatus {
  state: ShareState;
  doc?: string;
  /** the public link, with the share token; only given to callers that hold the main token */
  url?: string;
  /** epoch ms at which the link stops working unless there is activity */
  expiresAt?: number;
  /** why `state` is `error` */
  reason?: TsFailure;
  message?: string;
  /** Tailscale's page to enable Funnel (`reason` is `not-allowed`) */
  link?: string;
  /** why the last link ended (`state` is `off`) */
  stopped?: StopReason;
}

/** What the share needs from the doc host. */
export interface ShareTarget {
  has(docId: string): boolean;
  sync(docId: string): SyncDoc | undefined;
}

export interface ShareOptions {
  target: ShareTarget;
  webRoot?: string;
  /** link lifetime without activity; default `CW_SHARE_TIMEOUT_MS` or 60 min (D59) */
  timeoutMs?: number;
  /** how long `tailscale funnel` may take to print its URL; default `CW_SHARE_START_TIMEOUT_MS` or 20 s */
  startTimeoutMs?: number;
  /** `tailscale status` limit; default 10 s */
  statusTimeoutMs?: number;
  /** this host took over from a host that handed over: the share starts `off`, "stopped by handover" (D61) */
  cameFromHandover?: boolean;
  env?: NodeJS.ProcessEnv;
}

export class ShareError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_START_TIMEOUT_MS = 20_000;
export const MAX_VIEWERS = 50;
const TOUCH_EVERY_MS = 1000;

function envMs(v: string | undefined, fallback: number): number {
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ---- the public listener --------------------------------------------------------------------------------------

export interface PublicListener {
  server: Server;
  port: number;
  /** open viewer sockets */
  viewers(): number;
  close(): Promise<void>;
}

export interface PublicListenerOptions {
  webRoot: string;
  docId: string;
  /** the share token (not the main token) */
  token: string;
  sync(): SyncDoc | undefined;
  /** called for every request and every viewer message (resets the timer) */
  touch(): void;
}

/** Binds 127.0.0.1 only, on a free port. */
export async function startPublicListener(o: PublicListenerOptions): Promise<PublicListener> {
  const root = resolve(o.webRoot);
  const server = createServer((req, res) => {
    void (async () => {
      try {
        securityHeaders(res);
        if (req.method !== "GET" && req.method !== "HEAD") return plain(res, 405, "method not allowed");
        const url = new URL(req.url ?? "/", "http://localhost");
        const path = cleanPath(url.pathname);
        if (path === undefined) return plain(res, 403, "forbidden");
        // static app files carry no secret and no data
        if (isPublicAsset(path)) return await serveStatic(root, path, req, res);
        // the page itself needs the share token; every other path (/api, /rpc, /ctl, ...) does not exist here
        if (path !== "/") return plain(res, 404, "not found");
        if (!tokenOk(url.searchParams.get("token"), o.token)) return plain(res, 403, "forbidden");
        // only a request that carries the share token keeps the link alive: scanners must not
        o.touch();
        await serveStatic(root, "/", req, res);
      } catch {
        if (!res.headersSent) plain(res, 500, "server error");
        else res.destroy();
      }
    })();
  });

  // a viewer only ever sends sync step 1 (a state vector) and pings: 64 KiB is plenty
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return refuseUpgrade(socket, 400, "Bad Request");
    }
    if (!tokenOk(url.searchParams.get("token"), o.token)) return refuseUpgrade(socket, 403, "Forbidden");
    const m = /^\/sync\/([^/]+)$/.exec(url.pathname);
    if (!m) return refuseUpgrade(socket, 404, "Not Found");
    let docId: string;
    try {
      docId = decodeURIComponent(m[1]!);
    } catch {
      return refuseUpgrade(socket, 400, "Bad Request");
    }
    // only the shared doc
    if (docId !== o.docId) return refuseUpgrade(socket, 404, "Not Found");
    const sync = o.sync();
    if (!sync) return refuseUpgrade(socket, 404, "Not Found");
    o.touch(); // the share token was valid
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      // too many viewers: the socket is accepted and closed with 1013 ("try again later")
      if (wss.clients.size > MAX_VIEWERS) return ws.close(1013, "too many viewers");
      ws.on("message", () => o.touch());
      sync.connect(ws, undefined, { readOnly: true });
    });
  });

  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", fail);
      done();
    });
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    server,
    port,
    viewers: () => wss.clients.size,
    close: () =>
      new Promise<void>((done) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

// ---- the share ------------------------------------------------------------------------------------------------

/** Funnel children alive in this process; a process that exits kills them (the funnel removes its config itself on SIGTERM). */
const children = new Set<ChildProcess>();
let exitHook = false;
function trackChild(c: ChildProcess): void {
  children.add(c);
  c.once("exit", () => children.delete(c));
  if (!exitHook) {
    exitHook = true;
    process.on("exit", () => {
      for (const k of children) {
        try {
          k.kill("SIGTERM");
        } catch {
          // already gone
        }
      }
    });
  }
}

function killChild(c: ChildProcess): Promise<void> {
  return new Promise((done) => {
    if (c.exitCode !== null || c.signalCode !== null) return done();
    // the guard escalates to SIGKILL on tailscale after 3 s itself; killing the guard sooner would orphan it
    const hard = setTimeout(() => c.kill("SIGKILL"), 5000);
    const giveUp = setTimeout(done, 6000);
    giveUp.unref();
    c.once("exit", () => {
      clearTimeout(hard);
      clearTimeout(giveUp);
      done();
    });
    c.kill("SIGTERM");
  });
}

interface Live {
  doc: string;
  token: string;
  listener?: PublicListener;
  child?: ChildProcess;
  timer?: ReturnType<typeof setTimeout>;
  off?: () => void;
}

export class Share {
  private current: ShareStatus;
  private live: Live | undefined;
  private starting: Promise<ShareStatus> | undefined;
  private gen = 0;
  private lastTouch = 0;
  private name: string | undefined;
  private readonly timeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly root: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly opts: ShareOptions) {
    this.env = opts.env ?? process.env;
    this.timeoutMs = opts.timeoutMs ?? envMs(this.env.CW_SHARE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
    this.startTimeoutMs = opts.startTimeoutMs ?? envMs(this.env.CW_SHARE_START_TIMEOUT_MS, DEFAULT_START_TIMEOUT_MS);
    this.root = opts.webRoot ?? defaultWebRoot();
    this.current = opts.cameFromHandover ? { state: "off", stopped: "handover" } : { state: "off" };
  }

  status(): ShareStatus {
    return { ...this.current };
  }

  /** The MagicDNS name of this machine, once a start has seen it (used by the address list). */
  get dnsName(): string | undefined {
    return this.name;
  }

  /** The share token of the running link, for tests and the address checks; undefined when nothing runs. */
  get token(): string | undefined {
    return this.live?.token;
  }

  /** Public listener port while a link runs. */
  get publicPort(): number | undefined {
    return this.live?.listener?.port;
  }

  /** Address the public listener is bound to (always 127.0.0.1). */
  get publicAddress(): string | undefined {
    const a = this.live?.listener?.server.address();
    return typeof a === "object" && a ? a.address : undefined;
  }

  get viewers(): number {
    return this.live?.listener?.viewers() ?? 0;
  }

  start(docId: string): Promise<ShareStatus> {
    if (this.starting) {
      if (this.current.doc === docId) return this.starting;
      return Promise.reject(new ShareError(`already sharing "${String(this.current.doc)}"; stop that first`, 409));
    }
    if (this.current.state === "live") {
      if (this.current.doc === docId) return Promise.resolve(this.status());
      return Promise.reject(new ShareError(`already sharing "${String(this.current.doc)}"; stop that first`, 409));
    }
    if (!this.opts.target.has(docId)) return Promise.reject(new ShareError(`unknown doc "${docId}"`, 404));
    const p = this.run(docId).finally(() => {
      if (this.starting === p) this.starting = undefined;
    });
    this.starting = p;
    return p;
  }

  private async run(docId: string): Promise<ShareStatus> {
    const gen = ++this.gen;
    this.current = { state: "starting", doc: docId };
    const live: Live = { doc: docId, token: newToken() };
    this.live = live;
    const stale = (): boolean => gen !== this.gen;
    try {
      const pre = await preflight(this.opts.statusTimeoutMs ?? 10_000, this.env);
      if (stale()) return this.status();
      if (!pre.ok) return await this.fail(gen, pre.reason, pre.message);
      this.name = pre.dnsName;

      live.listener = await startPublicListener({
        webRoot: this.root,
        docId,
        token: live.token,
        sync: () => this.opts.target.sync(docId),
        touch: () => this.touch(),
      });
      if (stale()) {
        await live.listener.close();
        return this.status();
      }

      const funnel = await this.runFunnel(live, live.listener.port, pre.dnsName, stale);
      if (stale()) return this.status();
      if (!funnel.ok) return await this.fail(gen, funnel.reason, funnel.message, funnel.link);

      const sync = this.opts.target.sync(docId);
      if (sync) {
        const onUpdate = (): void => this.touch();
        sync.ydoc.on("update", onUpdate);
        live.off = () => sync.ydoc.off("update", onUpdate);
      }
      const url = `https://${funnel.host}/?doc=${encodeURIComponent(docId)}&token=${encodeURIComponent(live.token)}&view=1`;
      this.current = { state: "live", doc: docId, url, expiresAt: Date.now() + this.timeoutMs };
      this.lastTouch = Date.now();
      this.arm(live);
      return this.status();
    } catch (e) {
      if (stale()) return this.status();
      return await this.fail(gen, "failed", e instanceof Error ? e.message : String(e));
    }
  }

  /** Spawns the foreground funnel and waits until it prints its URL, is refused, exits or times out. */
  private runFunnel(
    live: Live,
    port: number,
    dnsName: string,
    stale: () => boolean,
  ): Promise<{ ok: true; host: string } | { ok: false; reason: TsFailure; message: string; link?: string }> {
    return new Promise((resolveFunnel) => {
      let child: ChildProcess;
      try {
        child = spawnFunnel(["funnel", "--https=443", `http://127.0.0.1:${port}`], this.env);
      } catch (e) {
        return resolveFunnel({ ok: false, reason: "failed", message: String((e as Error).message ?? e) });
      }
      live.child = child;
      trackChild(child);
      let buf = "";
      let settled = false;
      const done = (r: Parameters<typeof resolveFunnel>[0]): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveFunnel(r);
      };
      const timer = setTimeout(() => {
        const line = lastLine(buf);
        done({ ok: false, reason: "failed", message: line ? `Tailscale did not start the link in time: ${line}` : "Tailscale did not start the link in time" });
      }, this.startTimeoutMs);
      timer.unref();
      const onData = (d: Buffer): void => {
        if (settled) return;
        if (buf.length < 20_000) buf += d.toString("utf8");
        const r = readFunnelOutput(buf);
        if (r.kind === "ready") done({ ok: true, host: r.host || dnsName });
        else if (r.kind === "not-allowed") {
          done({
            ok: false,
            reason: "not-allowed",
            message: "Funnel is off for your tailnet.",
            ...(r.link ? { link: r.link } : {}),
          });
        }
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      child.on("error", (e) => {
        const code = (e as NodeJS.ErrnoException).code;
        done({
          ok: false,
          reason: code === "ENOENT" ? "not-installed" : "failed",
          message: code === "ENOENT" ? "Tailscale is not installed. Install Tailscale and log in." : String(e.message),
        });
      });
      child.on("exit", (code, signal) => {
        if (!settled) {
          const line = lastLine(buf);
          return done({
            ok: false,
            reason: "failed",
            message: line || `tailscale funnel ended (${signal ?? `exit ${String(code)}`}) before the link was ready`,
          });
        }
        // the funnel went away while the link was live
        if (!stale() && this.live === live && this.current.state === "live") {
          void this.stopWith({ state: "error", doc: live.doc, reason: "failed", message: "Tailscale stopped the public link." });
        }
      });
    });
  }

  /** Any request or viewer message on the public listener, or an update of the shared doc: the timer starts over. */
  private touch(): void {
    const live = this.live;
    if (!live || this.current.state !== "live") return;
    const now = Date.now();
    if (now - this.lastTouch < Math.min(TOUCH_EVERY_MS, Math.floor(this.timeoutMs / 10))) return;
    this.lastTouch = now;
    this.current = { ...this.current, expiresAt: now + this.timeoutMs };
    this.arm(live);
  }

  private arm(live: Live): void {
    clearTimeout(live.timer);
    const wait = Math.max(0, (this.current.expiresAt ?? Date.now()) - Date.now());
    live.timer = setTimeout(() => {
      // a touch may have moved the deadline in the meantime
      if (this.live === live && (this.current.expiresAt ?? 0) > Date.now() + 5) return this.arm(live);
      void this.stop("timeout");
    }, wait);
    live.timer.unref();
  }

  private async fail(gen: number, reason: TsFailure, message: string, link?: string): Promise<ShareStatus> {
    if (gen !== this.gen) return this.status();
    const doc = this.live?.doc;
    await this.teardown();
    this.current = { state: "error", ...(doc ? { doc } : {}), reason, message, ...(link ? { link } : {}) };
    return this.status();
  }

  /** Stops the link: kills the funnel, closes the listener and all viewer sockets, drops the share token. */
  async stop(reason: StopReason = "user"): Promise<ShareStatus> {
    return this.stopWith({ state: "off", stopped: reason });
  }

  private async stopWith(next: ShareStatus): Promise<ShareStatus> {
    this.gen++;
    await this.teardown();
    this.current = next;
    return this.status();
  }

  private async teardown(): Promise<void> {
    const live = this.live;
    this.live = undefined;
    if (!live) return;
    clearTimeout(live.timer);
    live.off?.();
    await Promise.all([live.child ? killChild(live.child) : undefined, live.listener?.close()]);
  }
}

// ---- addresses for "Open on phone" ----------------------------------------------------------------------------

export interface NetAddress {
  kind: "local" | "lan" | "tailscale";
  label: string;
  url: string;
}

function inTailnet(ip: string): boolean {
  const p = ip.split(".").map(Number);
  return p[0] === 100 && p[1] !== undefined && p[1] >= 64 && p[1] <= 127;
}

/** The addresses at which this server can be reached (D64): this machine, LAN, Tailscale (100.64.0.0/10 and the MagicDNS name). */
export function listNet(http: { host: string; port: number; token: string }, doc: string | undefined, dnsName?: string): NetAddress[] {
  const wildcard = http.host === "0.0.0.0" || http.host === "::" || http.host === "";
  const q = `${doc ? `?doc=${encodeURIComponent(doc)}&` : "?"}token=${encodeURIComponent(http.token)}`;
  const url = (h: string): string => `http://${h}:${http.port}/${q}`;
  const out: NetAddress[] = [{ kind: "local", label: "This computer", url: url(wildcard ? "127.0.0.1" : http.host) }];
  const seen = new Set<string>();
  let tailscale = false;
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family !== "IPv4" || i.internal || seen.has(i.address)) continue;
      if (!wildcard && i.address !== http.host) continue;
      seen.add(i.address);
      if (inTailnet(i.address)) {
        tailscale = true;
        out.push({ kind: "tailscale", label: `Tailscale (${i.address})`, url: url(i.address) });
      } else out.push({ kind: "lan", label: `LAN (${i.address})`, url: url(i.address) });
    }
  }
  if (dnsName && tailscale) out.push({ kind: "tailscale", label: `Tailscale (${dnsName})`, url: url(dnsName) });
  return out;
}
