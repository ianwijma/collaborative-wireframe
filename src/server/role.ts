import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { WebSocket } from "ws";
import type { ToolContext } from "../mcp/context.js";
import { ToolSession, type Notice, type TextResult } from "../mcp/session.js";
import { Store, defaultHome, pidAlive } from "../store/db.js";
import { DEFAULT_DOC, DocHost, isValidDocName, type DocHostOptions } from "./host.js";
import { newToken, type RpcRoutes } from "./http.js";
import { DEFAULT_PORT } from "./port.js";

/*
 * Roles of a `cw mcp` process (D19, spec 2.1, plan M6 section 1).
 *   host      owns `<home>/host.lock`, the store, the HTTP/WS server (started at process start) and the Funnel
 *   follower  proxies every tool call to the host (`POST /rpc`) and gets notifications on `WS /ctl`
 *   solo      the lock is held but no host answers (OQ-81): in memory, warning in every result, HTTP on first open_canvas
 * Files in the home dir: `host.lock` (pid, the mutex) and `host.json` (0600, written by the lock owner only).
 */

/** The discovery file `<home>/host.json`. `token` is the browser token, `rpcSecret` is only for `/rpc` and `/ctl`. */
export interface HostInfo {
  pid: number;
  port: number;
  token: string;
  rpcSecret: string;
  startedAt: number;
}

export const lockFile = (home: string): string => join(home, "host.lock");
export const hostFile = (home: string): string => join(home, "host.json");

/** The pid written in `host.lock`, or undefined (no file, not a number). */
export function readLockPid(home: string): number | undefined {
  try {
    const n = Number.parseInt(readFileSync(lockFile(home), "utf8").trim(), 10);
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

function isHostInfo(v: unknown): v is HostInfo {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    Number.isInteger(o.pid) &&
    Number.isInteger(o.port) &&
    typeof o.token === "string" &&
    o.token !== "" &&
    typeof o.rpcSecret === "string" &&
    o.rpcSecret !== "" &&
    typeof o.startedAt === "number"
  );
}

/**
 * POSIX: a host.json that another user owns, or that group/other can read or write, is not trusted (it carries
 * the token and the rpc secret, and anyone who could write it could point followers at their own server).
 */
function trustedFile(path: string): boolean {
  if (process.platform === "win32" || typeof process.getuid !== "function") return true;
  try {
    const st = statSync(path);
    return st.uid === process.getuid() && (st.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

/** `host.json` as written, with no check on who the pid is (but it must be ours and private). */
export function readHostInfo(home: string): HostInfo | undefined {
  try {
    if (!trustedFile(hostFile(home))) return undefined;
    const v: unknown = JSON.parse(readFileSync(hostFile(home), "utf8"));
    return isHostInfo(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Slack for the clock resolution of process start times (btime / `ps lstart` are whole seconds). */
const START_SLACK_MS = 2000;

let clkTck: number | undefined;
function clockTicks(): number {
  if (clkTck === undefined) {
    clkTck = 100;
    try {
      const n = Number.parseInt(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8", timeout: 2000 }).trim(), 10);
      if (Number.isFinite(n) && n > 0) clkTck = n;
    } catch {
      // the usual 100
    }
  }
  return clkTck;
}

/** When the process `pid` started (ms since the epoch), or undefined when this platform cannot tell. */
export function processStartMs(pid: number): number | undefined {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // `comm` may hold spaces and parens: the fields after the last ")" start at field 3, so starttime (22) is index 19
      const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      const btime = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
      if (!Number.isFinite(ticks) || btime === undefined) return undefined;
      return Number(btime) * 1000 + (ticks / clockTicks()) * 1000;
    }
    if (process.platform === "win32") return undefined;
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim();
    const t = Date.parse(out);
    return Number.isFinite(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The pid in `host.lock` when the lock is stale although that pid is alive (a host crashed and its pid was reused):
 * a process that started AFTER the lock file was written cannot be the one that wrote it. A pid that started before
 * is live, however slow it is (a long export, a slow /ctl handshake); an unknown start time counts as live.
 */
export async function staleLockPid(
  home: string,
  o: { isAlive?: (pid: number) => boolean; startMs?: (pid: number) => number | undefined; slackMs?: number } = {},
): Promise<number | undefined> {
  const pid = readLockPid(home);
  if (pid === undefined || pid === process.pid || !(o.isAlive ?? pidAlive)(pid)) return undefined; // a dead pid is taken over anyway
  let written: number;
  try {
    written = statSync(lockFile(home)).mtimeMs;
  } catch {
    return undefined;
  }
  const started = (o.startMs ?? processStartMs)(pid);
  if (started === undefined) return undefined;
  return started > written + (o.slackMs ?? START_SLACK_MS) ? pid : undefined;
}

/** `host.json` only when its pid is the live holder of `host.lock`; anything else is stale and ignored. */
export function liveHostInfo(home: string, isAlive: (pid: number) => boolean = pidAlive): HostInfo | undefined {
  const info = readHostInfo(home);
  if (!info || readLockPid(home) !== info.pid || !isAlive(info.pid)) return undefined;
  return info;
}

/** tmp file (0600) + rename, so a reader never sees half a file. */
export function writeHostInfo(home: string, info: HostInfo): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = `${hostFile(home)}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, hostFile(home));
}

/** Removes `host.json` only when it names `pid` (a successor's file is not ours to delete). */
export function removeHostInfo(home: string, pid: number = process.pid): void {
  if (readHostInfo(home)?.pid !== pid) return;
  try {
    unlinkSync(hostFile(home));
  } catch {
    // gone
  }
}

export interface FollowerRef {
  pid: number;
  startedAt: number;
}

/** The successor of a graceful handover: the oldest live registered follower (ties: lowest pid). */
export function pickSuccessor(followers: FollowerRef[], isAlive: (pid: number) => boolean = pidAlive): number | undefined {
  const live = followers.filter((f) => f.pid !== process.pid && isAlive(f.pid));
  live.sort((a, b) => a.startedAt - b.startedAt || a.pid - b.pid);
  return live[0]?.pid;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const SESSION_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_BODY = 32 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

interface Follower {
  ws: WebSocket;
  pid?: number;
  startedAt: number;
  clientName?: string;
  sessionId?: string;
}

/** The host side of `/rpc` and `/ctl`: one `ToolSession` per follower, the follower list for the handover. */
export class HostServices {
  private readonly sessions = new Map<string, ToolSession>();
  private readonly followers = new Set<Follower>();

  constructor(
    private readonly getHost: () => DocHost,
    readonly secret: string,
  ) {}

  routes(): RpcRoutes {
    return {
      secret: this.secret,
      handle: (req, res) => this.handle(req, res),
      ctl: (ws) => this.connect(ws),
    };
  }

  /** registered followers with a pid */
  get registered(): FollowerRef[] {
    return [...this.followers].filter((f): f is Follower & { pid: number } => f.pid !== undefined && f.ws.readyState === WebSocket.OPEN).map((f) => ({ pid: f.pid, startedAt: f.startedAt }));
  }

  private sessionFor(sessionId: string, name: string | undefined, activeDoc: string | undefined): ToolSession {
    let s = this.sessions.get(sessionId);
    if (!s) {
      const ctx: ToolContext = { host: this.getHost(), session: sessionId };
      s = new ToolSession(ctx, (n) => this.push(sessionId, n));
      this.sessions.set(sessionId, s);
    }
    if (name) s.ctx.clientName = name;
    if (!s.ctx.activeDoc && activeDoc && isValidDocName(activeDoc)) {
      // the follower had a canvas open before the host changed: the new host's session continues on it
      try {
        s.ctx.host.ensureDoc(activeDoc);
        s.ctx.activeDoc = activeDoc;
        s.watch();
      } catch {
        // the tool says "call open_canvas first"
      }
    }
    return s;
  }

  private push(sessionId: string, notice: Notice): void {
    for (const f of this.followers) {
      if (f.sessionId === sessionId && f.ws.readyState === WebSocket.OPEN) f.ws.send(JSON.stringify({ type: "notify", notice }));
    }
  }

  private draining = false;
  private inflight = 0;
  private idle: Array<() => void> = [];

  /**
   * Handover step: no new `/rpc` (they get 503 and the follower retries on the new host), then wait until the
   * calls that run have answered, at most `maxMs`.
   */
  async drain(maxMs = 10_000): Promise<void> {
    this.draining = true;
    if (this.inflight === 0) return;
    await new Promise<void>((done) => {
      const t = setTimeout(done, maxMs);
      this.idle.push(() => {
        clearTimeout(t);
        done();
      });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.draining) return sendJson(res, 503, { error: "the cw host is handing over; retry" });
    this.inflight++;
    try {
      await this.run(req, res);
    } finally {
      this.inflight--;
      if (this.inflight === 0) for (const f of this.idle.splice(0)) f();
    }
  }

  private async run(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: { tool?: unknown; args?: unknown; client?: { name?: unknown; sessionId?: unknown; activeDoc?: unknown } };
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: "bad request" });
    }
    const client = body.client ?? {};
    const sessionId = client.sessionId;
    if (typeof body.tool !== "string" || typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) {
      return sendJson(res, 400, { error: "bad request" });
    }
    const args = typeof body.args === "object" && body.args !== null && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
    const session = this.sessionFor(
      sessionId,
      typeof client.name === "string" ? client.name : undefined,
      typeof client.activeDoc === "string" ? client.activeDoc : undefined,
    );
    // the follower gave up (its MCP client cancelled): wait_for_comments and the like stop
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const result: TextResult =
      body.tool === "@comments" ? { content: [{ type: "text", text: session.commentsJson() }] } : await session.call(body.tool, args, abort.signal);
    if (!res.destroyed) sendJson(res, 200, { result });
  }

  private connect(ws: WebSocket): void {
    const f: Follower = { ws, startedAt: Date.now() };
    this.followers.add(f);
    ws.on("message", (raw) => {
      try {
        const m = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (m.type !== "hello") return;
        if (Number.isInteger(m.pid)) f.pid = m.pid as number;
        if (typeof m.startedAt === "number") f.startedAt = m.startedAt;
        if (typeof m.clientName === "string") f.clientName = m.clientName;
        if (typeof m.sessionId === "string" && SESSION_ID.test(m.sessionId)) f.sessionId = m.sessionId;
      } catch {
        // not ours
      }
    });
    ws.on("close", () => {
      this.followers.delete(f);
      const id = f.sessionId;
      if (id && ![...this.followers].some((o) => o.sessionId === id)) {
        this.sessions.get(id)?.dispose();
        this.sessions.delete(id);
      }
    });
    ws.on("error", () => undefined);
  }

  /**
   * Tells every follower who the next host is. `prefer`: the successor picked before the drain; it is kept while it is
   * still registered and alive, otherwise one new pick is made. Returns the pid named (the one choice the caller uses
   * for host.json too), or undefined when there is no live follower.
   */
  async handover(prefer?: number, isAlive: (pid: number) => boolean = pidAlive): Promise<number | undefined> {
    const registered = this.registered;
    const keep = prefer !== undefined && registered.some((f) => f.pid === prefer) && isAlive(prefer);
    const to = keep ? prefer : pickSuccessor(registered, isAlive);
    if (to === undefined) return undefined;
    const msg = JSON.stringify({ type: "handover", to });
    await Promise.all(
      [...this.followers]
        .filter((f) => f.ws.readyState === WebSocket.OPEN)
        .map((f) => new Promise<void>((done) => f.ws.send(msg, () => done()))),
    );
    return to;
  }

  dispose(): void {
    for (const s of this.sessions.values()) s.dispose();
    this.sessions.clear();
  }
}

/** The follower side of `/rpc`; rejects with the socket error (`code` ECONNREFUSED: the call never reached a host). */
export function rpcPost(info: HostInfo, body: unknown, signal?: AbortSignal): Promise<TextResult> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: info.port,
        path: "/rpc",
        method: "POST",
        agent: false,
        headers: { "content-type": "application/json", "content-length": data.length, "x-cw-secret": info.rpcSecret },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("close", () => {
          if (!res.complete) return reject(Object.assign(new Error("connection lost"), { code: "ECONNRESET" }));
          try {
            // 503: the host is handing over and never ran the call
            if (res.statusCode === 503) throw Object.assign(new Error("the cw host is handing over"), { code: "EHANDOVER" });
            if (res.statusCode !== 200) throw new Error(`cw host answered ${res.statusCode}`);
            resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { result: TextResult }).result);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    const onAbort = (): void => void req.destroy(new Error("aborted"));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    req.end(data);
  });
}

export interface NodeOptions extends DocHostOptions {
  /** data dir (default `CW_HOME` or `~/.cw`) */
  home?: string;
  /** `--port` / `CW_PORT` was given: it wins over the port in `host.json` */
  portExplicit?: boolean;
  log?: (line: string) => void;
  /** a follower waits this long for a live host before it runs alone (default 5000) */
  fallbackMs?: number;
  /** after a host crash a follower waits this long (+ jitter up to the same) before it takes the lock (default 1500) */
  crashDelayMs?: number;
  /** a successor retries the lock this long (default 5000) */
  lockRetryMs?: number;
  /** a successor retries the old port this long (default 2000) */
  portRetryMs?: number;
}

export type Role = "host" | "follower" | "solo" | "orphan";

/**
 * One `cw mcp` process: tries to become the host, else follows. `ctx` is stable (its `host` is replaced when a
 * follower becomes the host); `backend` is what the MCP server calls.
 *
 * Names for the share module:
 *   `ctx.host.onShutdown(fn)`      runs before a graceful handover or exit (stop the Funnel here), `fn(reason)`
 *   `ctx.host.cameFromHandover`    true on a host that took over from a handing-over host (share starts `off`, `stopped:"handover"`)
 */
export class CwNode {
  readonly session = randomBytes(3).toString("hex");
  readonly home: string;
  readonly ctx: ToolContext;
  role: Role = "follower";
  readonly startedAt = Date.now();
  private store: Store | undefined;
  private services: HostServices | undefined;
  private hostInfo: HostInfo | undefined;
  private local: ToolSession | undefined;
  private notifier: ((n: Notice) => void) | undefined;
  private ctl: WebSocket | undefined;
  private info: HostInfo | undefined;
  private handoverTo: number | undefined;
  private closing = false;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(private readonly opts: NodeOptions = {}) {
    this.home = opts.home ?? defaultHome();
    // a shell until this process is the host
    this.ctx = { host: new DocHost({ session: this.session }), session: this.session };
    if (opts.log) this.ctx.log = opts.log;
  }

  private log(line: string): void {
    this.opts.log?.(line);
  }

  /** What the MCP server calls: the local tools when this process is the host, the host's over `/rpc` otherwise. */
  readonly backend = {
    call: (name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<TextResult> => this.call(name, args, signal),
    commentsJson: async (): Promise<string> => {
      const r = await this.call("@comments", {});
      return r.content[0]?.type === "text" ? r.content[0].text : "[]";
    },
    setNotifier: (fn: (n: Notice) => void): void => {
      this.notifier = fn;
    },
    setClientName: (name: string): void => {
      this.ctx.clientName = name;
      this.hello();
    },
  };

  async start(): Promise<void> {
    if (this.opts.store) return this.becomeHost(this.opts.store, false);
    const store = await this.openStore();
    // a fresh start: new token and secret (only a handover or a crash takeover reuses the old ones)
    if (store) return this.becomeHost(store, false, false);
    // another live process holds the lock: follow it, or run alone when it does not answer (OQ-81)
    const r = await this.electOrFollow({ electAfterMs: Number.POSITIVE_INFINITY, giveUpMs: this.opts.fallbackMs ?? 5000 });
    if (r === "none") this.runSolo();
  }

  // ---- host ----

  /** `Store.tryOpen`, also taking over a lock whose live pid is no host (a crashed host's reused pid). */
  private async openStore(): Promise<Store | undefined> {
    const store = Store.tryOpen({ home: this.home });
    if (store) return store;
    const stale = await staleLockPid(this.home);
    return stale === undefined ? undefined : Store.tryOpen({ home: this.home, stalePid: stale });
  }

  /** `reuse`: keep token, secret and port of `host.json` (a handover or a crash takeover; a fresh start makes new ones). */
  private async becomeHost(store: Store, fromHandover: boolean, reuse = true): Promise<void> {
    const prev = reuse && store.home ? readHostInfo(store.home) : undefined;
    const token = prev?.token ?? newToken();
    const secret = prev?.rpcSecret ?? randomBytes(32).toString("base64url");
    const port = prev && !this.opts.portExplicit ? prev.port : (this.opts.port ?? DEFAULT_PORT);
    const services = new HostServices(() => this.ctx.host, secret);
    // the shell of a follower is replaced by the real host; the client name and canvas of this process stay
    const { port: _p, token: _t, store: _s, ...rest } = this.opts;
    void _p;
    void _t;
    void _s;
    const host = new DocHost({
      ...rest,
      session: this.session,
      store,
      token,
      port,
      rpc: services.routes(),
      ...(prev ? { retryPortMs: this.opts.portRetryMs ?? 2000 } : {}),
      ...(fromHandover ? { cameFromHandover: true } : {}),
    });
    try {
      await host.ensureServer();
      if (this.ctx.activeDoc) host.ensureDoc(this.ctx.activeDoc);
    } catch (e) {
      await host.close().catch(() => undefined);
      store.close();
      throw e;
    }
    const old = this.ctx.host;
    this.ctx.host = host;
    if (fromHandover) this.ctx.cameFromHandover = true;
    void old.close().catch(() => undefined);
    this.store = store;
    this.services = services;
    this.local?.dispose();
    this.local = new ToolSession(this.ctx, (n) => this.notifier?.(n));
    if (this.ctx.activeDoc) this.local.watch();
    this.role = "host";
    if (store.home) {
      this.hostInfo = { pid: process.pid, port: host.running!.port, token: host.running!.token, rpcSecret: secret, startedAt: Date.now() };
      writeHostInfo(store.home, this.hostInfo);
    }
    this.log(`cw: host on port ${host.running!.port}`);
  }

  /** In memory, alone, with the warning in every result; HTTP starts at the first open_canvas (OQ-81). */
  private runSolo(): void {
    const store = new Store(":memory:", { warning: `another cw process owns ${this.home}; this session is not saved` });
    this.store = store;
    const { store: _s, ...rest } = this.opts;
    void _s;
    this.ctx.host = new DocHost({ ...rest, session: this.session, store });
    this.local = new ToolSession(this.ctx, (n) => this.notifier?.(n));
    this.role = "solo";
    this.log(`cw: ${store.warning}`);
  }

  // ---- follower ----

  /**
   * Looks for a live host to follow; after `electAfterMs` it also tries to take the lock (the host is gone).
   * "host": this process took over. "follower": connected. "none": `giveUpMs` passed.
   */
  private async electOrFollow(o: { excludePid?: number; electAfterMs: number; giveUpMs: number }): Promise<"host" | "follower" | "none"> {
    const t0 = Date.now();
    while (!this.closing && Date.now() - t0 < o.giveUpMs) {
      const info = liveHostInfo(this.home);
      if (info && info.pid !== o.excludePid && info.pid !== process.pid && (await this.connectCtl(info))) return "follower";
      if (Date.now() - t0 >= o.electAfterMs) {
        const store = await this.openStore();
        if (store) {
          await this.becomeHost(store, false);
          return "host";
        }
      }
      await sleep(100);
    }
    return "none";
  }

  private connectCtl(info: HostInfo): Promise<boolean> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ctl`, { headers: { "x-cw-secret": info.rpcSecret } });
      let opened = false;
      ws.on("open", () => {
        opened = true;
        this.ctl = ws;
        this.info = info;
        this.handoverTo = undefined;
        this.role = "follower";
        this.hello();
        resolve(true);
      });
      ws.on("message", (raw) => {
        try {
          const m = JSON.parse(raw.toString()) as { type?: string; to?: number; notice?: Notice };
          if (m.type === "notify" && m.notice) this.notifier?.(m.notice);
          else if (m.type === "handover" && typeof m.to === "number") this.handoverTo = m.to;
        } catch {
          // not ours
        }
      });
      ws.on("error", () => undefined);
      ws.on("close", () => {
        if (!opened) return resolve(false);
        if (this.ctl === ws) this.ctl = undefined;
        if (!this.closing) void this.onCtlClosed(info);
      });
    });
  }

  private hello(): void {
    if (this.ctl?.readyState !== WebSocket.OPEN) return;
    const m = { type: "hello", pid: process.pid, startedAt: this.startedAt, sessionId: this.session, clientName: this.ctx.clientName };
    this.ctl.send(JSON.stringify(m));
  }

  /** The host went away: a handover names the successor, a crash is a race for the lock (OQ-100). */
  private async onCtlClosed(old: HostInfo): Promise<void> {
    this.role = "orphan";
    const to = this.handoverTo;
    this.handoverTo = undefined;
    try {
      if (to === process.pid) {
        // successor: the old host closes its store and releases the lock; take it as soon as it is free
        const t0 = Date.now();
        let failed = false;
        while (!this.closing && Date.now() - t0 < (this.opts.lockRetryMs ?? 5000)) {
          const store = Store.tryOpen({ home: this.home });
          if (store) {
            try {
              return await this.becomeHost(store, true);
            } catch (e) {
              // not orphaned for good: look for a host, or take the lock, like after a crash
              this.log(`cw: could not take over as host: ${e instanceof Error ? e.message : String(e)}`);
              failed = true;
              break;
            }
          }
          await sleep(100);
        }
        const r = await this.electOrFollow({ excludePid: old.pid, electAfterMs: failed ? 1000 : Number.POSITIVE_INFINITY, giveUpMs: failed ? 15000 : 10000 });
        if (r === "none") await this.recover(old.pid);
      } else if (to !== undefined) {
        // another follower is the successor: follow it; take the lock only when it never shows up
        const r = await this.electOrFollow({ excludePid: old.pid, electAfterMs: 3000, giveUpMs: 15000 });
        if (r === "none") await this.recover(old.pid);
      } else {
        const base = this.opts.crashDelayMs ?? 1500;
        await sleep(base + Math.random() * base);
        const r = await this.electOrFollow({ excludePid: old.pid, electAfterMs: 0, giveUpMs: 15000 });
        if (r === "none") await this.recover(old.pid);
      }
    } catch (e) {
      this.log(`cw: could not continue after the host left: ${e instanceof Error ? e.message : String(e)}`);
      // still not a host or a follower: keep trying (an orphan must not stay one)
      if (!this.closing && this.role === "orphan") await this.recover(old.pid).catch(() => undefined);
    }
  }

  /**
   * An orphaned follower re-checks every few seconds: a live host to follow, a free lock, or a lock that is stale
   * (dead pid, or a reused pid that answers no host) to take over.
   */
  private async recover(excludePid: number): Promise<void> {
    while (!this.closing && this.role === "orphan") {
      try {
        const r = await this.electOrFollow({ excludePid, electAfterMs: 0, giveUpMs: 15000 });
        if (r !== "none") return;
      } catch (e) {
        this.log(`cw: could not become host: ${e instanceof Error ? e.message : String(e)}`);
      }
      await sleep(2000 + Math.random() * 1000);
    }
  }

  // ---- calls ----

  private async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<TextResult> {
    for (let attempt = 0; ; attempt++) {
      if (this.local) {
        if (name === "@comments") return { content: [{ type: "text", text: this.local.commentsJson() }] };
        return this.local.call(name, args, signal);
      }
      const info = this.info;
      if (!info || this.role !== "follower") {
        // between hosts: wait for the new one (a crash takes a few seconds)
        if (attempt === 0 && (await this.settle(8000))) continue;
        return fail("no cw host is reachable; retry");
      }
      try {
        const r = await rpcPost(
          info,
          { tool: name, args, client: { name: this.ctx.clientName, sessionId: this.session, activeDoc: this.ctx.activeDoc } },
          signal,
        );
        if (name === "open_canvas" && !r.isError) this.ctx.activeDoc = typeof args.doc === "string" ? args.doc : DEFAULT_DOC;
        return r;
      } catch (e) {
        if (signal?.aborted) return fail("cancelled");
        // never delivered (nobody listens, or the host refused it while handing over): once more on the new host
        const code = (e as NodeJS.ErrnoException).code;
        const neverRan = code === "ECONNREFUSED" || code === "EHANDOVER";
        if (neverRan && attempt === 0) {
          this.role = "orphan";
          if (await this.settle(8000)) continue;
        }
        if (neverRan) return fail("the cw host changed; retry");
        return fail("the cw host changed during this call; it may have run — read_canvas before retrying");
      }
    }
  }

  /** Waits until this process is the host or follows one again. */
  private async settle(ms: number): Promise<boolean> {
    const t0 = Date.now();
    while (!this.closing && Date.now() - t0 < ms) {
      if (this.local || (this.role === "follower" && this.ctl?.readyState === WebSocket.OPEN)) return true;
      await sleep(50);
    }
    return false;
  }

  // ---- shutdown ----

  /** Flushes and closes the store; used on `beforeExit`. */
  saveAll(): void {
    try {
      this.store?.close();
    } catch {
      // the process is going away
    }
  }

  /**
   * Graceful exit (stdin close, SIGINT, SIGTERM). A host runs its shutdown hooks (the Funnel stops), names the oldest
   * live follower as successor, closes HTTP, the store and the lock. Without followers it just stops.
   */
  async shutdown(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    for (const t of this.timers) clearTimeout(t);
    this.ctl?.close();
    if (this.role !== "host") {
      await this.ctx.host.close().catch(() => undefined);
      this.saveAll();
      return;
    }
    const host = this.ctx.host;
    let successor = this.services ? pickSuccessor(this.services.registered) : undefined;
    await host.runShutdownHooks(successor === undefined ? "exit" : "handover");
    // no new /rpc (503: the follower retries on the new host), let the running ones answer, then tell and close
    if (this.services) await this.services.drain();
    // followers may have changed during the drain: the one named in the message is the one host.json is kept for
    if (this.services) successor = await this.services.handover(successor);
    this.local?.dispose();
    this.services?.dispose();
    await host.close().catch(() => undefined);
    this.saveAll();
    if (successor === undefined) removeHostInfo(this.home);
  }
}

function fail(text: string): TextResult {
  return { content: [{ type: "text", text }], isError: true };
}
