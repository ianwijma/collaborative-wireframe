import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { DocHost } from "../src/server/host.js";
import { rpcAuthOk } from "../src/server/http.js";
import { listenOnFreePort } from "../src/server/port.js";
import { CwNode, HostServices, hostFile, liveHostInfo, pickSuccessor, processStartMs, readHostInfo, removeHostInfo, rpcPost, staleLockPid, writeHostInfo, type HostInfo } from "../src/server/role.js";
import { Store, secureHome, takeLock } from "../src/store/db.js";

const closers: Array<() => unknown> = [];
const homes: string[] = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await Promise.resolve(c()).catch(() => undefined);
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cw-handover-"));
  homes.push(d);
  return d;
}

const info = (over: Partial<HostInfo> = {}): HostInfo => ({ pid: process.pid, port: 7357, token: "tok", rpcSecret: "sec", startedAt: 1, ...over });

describe("host.json", () => {
  it("is written 0600 through a tmp file (no leftovers) and read back", () => {
    const home = tmp();
    writeHostInfo(home, info());
    expect(statSync(hostFile(home)).mode & 0o777).toBe(0o600);
    expect(readdirSync(home).filter((f) => f.includes("tmp"))).toEqual([]);
    expect(readHostInfo(home)).toEqual(info());
    writeHostInfo(home, info({ port: 7358 }));
    expect(readHostInfo(home)?.port).toBe(7358);
  });

  it("is ignored unless its pid is the live holder of host.lock", () => {
    const home = tmp();
    writeHostInfo(home, info());
    expect(liveHostInfo(home)).toBeUndefined(); // no lock
    writeFileSync(join(home, "host.lock"), String(process.pid + 1));
    expect(liveHostInfo(home)).toBeUndefined(); // lock held by someone else
    writeFileSync(join(home, "host.lock"), String(process.pid));
    expect(liveHostInfo(home)?.token).toBe("tok");
    expect(liveHostInfo(home, () => false)).toBeUndefined(); // holder is dead
  });

  it("garbage is not a host.json, and only its own pid may delete it", () => {
    const home = tmp();
    writeFileSync(hostFile(home), '{"pid":"x"}');
    expect(readHostInfo(home)).toBeUndefined();
    writeHostInfo(home, info({ pid: process.pid + 1 }));
    removeHostInfo(home);
    expect(existsSync(hostFile(home))).toBe(true);
    removeHostInfo(home, process.pid + 1);
    expect(existsSync(hostFile(home))).toBe(false);
  });
});

describe("successor", () => {
  it("is the oldest live follower", () => {
    const alive = (pid: number): boolean => pid !== 12;
    expect(pickSuccessor([{ pid: 30, startedAt: 300 }, { pid: 20, startedAt: 100 }, { pid: 10, startedAt: 200 }], alive)).toBe(20);
    expect(pickSuccessor([{ pid: 12, startedAt: 1 }, { pid: 20, startedAt: 5 }], alive)).toBe(20); // dead ones are skipped
    expect(pickSuccessor([{ pid: 7, startedAt: 5 }, { pid: 3, startedAt: 5 }], alive)).toBe(3); // tie: lowest pid
    expect(pickSuccessor([], alive)).toBeUndefined();
    expect(pickSuccessor([{ pid: 12, startedAt: 1 }], alive)).toBeUndefined();
  });
});

describe("crash takeover", () => {
  it("two contenders for a dead host's lock: exactly one wins", () => {
    for (let round = 0; round < 20; round++) {
      const home = tmp();
      const lock = join(home, "host.lock");
      writeFileSync(lock, "2147483000"); // a pid that is not alive
      const results: boolean[] = [];
      // the second contender reads the stale lock while the first one takes it over
      results.push(takeLock(lock, { afterRead: () => results.push(takeLock(lock)) }));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    }
  });

  it("Store.close only unlinks a lock that holds our pid", () => {
    const home = tmp();
    const store = Store.tryOpen({ home });
    expect(store).toBeDefined();
    writeFileSync(join(home, "host.lock"), String(process.pid + 1)); // someone took over meanwhile
    store!.close();
    expect(readFileSync(join(home, "host.lock"), "utf8")).toBe(String(process.pid + 1));
    expect(Store.tryOpen({ home })).toBeUndefined();
  });
});

describe("port reuse", () => {
  it("waits for the old host to free the port, then takes the same one", async () => {
    const old = createServer();
    const port = await listenOnFreePort(old, "127.0.0.1", 0);
    const next = createServer();
    closers.push(() => next.close());
    setTimeout(() => old.close(), 300);
    expect(await listenOnFreePort(next, "127.0.0.1", port, 100, 2000)).toBe(port);
  });

  it("takes the next free port once the retry time is over", async () => {
    const busy = createServer();
    closers.push(() => busy.close());
    const port = await listenOnFreePort(busy, "127.0.0.1", 0);
    const next = createServer();
    closers.push(() => next.close());
    const got = await listenOnFreePort(next, "127.0.0.1", port, 100, 250);
    expect(got).not.toBe(port);
  });
});

function get(port: number, path: string, headers: Record<string, string> = {}, method = "GET", body?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("rpc auth", () => {
  async function startHost(): Promise<{ port: number; token: string; secret: string; services: HostServices; host: DocHost }> {
    const secret = "s".repeat(43);
    const token = "t".repeat(32);
    let host!: DocHost;
    const services = new HostServices(() => host, secret);
    host = new DocHost({ port: 0, bindHost: "127.0.0.1", token, rpc: services.routes() });
    closers.push(() => host.close());
    const http = await host.ensureServer();
    return { port: http.port, token, secret, services, host };
  }
  const call = (name: string, secret: string): { method: string; headers: Record<string, string>; body: string } => ({
    method: "POST",
    headers: { "x-cw-secret": secret, "content-type": "application/json" },
    body: JSON.stringify({ tool: name, args: {}, client: { name: "t", sessionId: "abc" } }),
  });

  it("answers /rpc only with the secret; the browser token and no secret get 403", async () => {
    const { port, token, secret } = await startHost();
    const ok = call("list_element_types", secret);
    expect(await get(port, "/rpc", ok.headers, ok.method, ok.body)).toBe(200);
    const bad = call("list_element_types", "wrong");
    expect(await get(port, "/rpc", bad.headers, bad.method, bad.body)).toBe(403);
    expect(await get(port, "/rpc", { "content-type": "application/json" }, "POST", ok.body)).toBe(403);
    // the browser token does not open /rpc, neither in the query nor as the secret header
    expect(await get(port, `/rpc?token=${token}`, {}, "POST", ok.body)).toBe(403);
    expect(await get(port, "/rpc", { "x-cw-secret": token }, "POST", ok.body)).toBe(403);
  });

  it("does not accept the rpc secret on browser routes", async () => {
    const { port, token, secret } = await startHost();
    expect(await get(port, `/?token=${secret}`)).toBe(403);
    expect(await get(port, "/", { "x-cw-secret": secret })).toBe(403);
    expect(await get(port, `/api/docs?token=${secret}`)).toBe(403);
    expect([200, 404, 503]).toContain(await get(port, `/?token=${token}`));
  });

  it("/ctl upgrades only with the secret", async () => {
    const { port, token, secret } = await startHost();
    const open = (headers: Record<string, string>, query = ""): Promise<boolean> =>
      new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ctl${query}`, { headers });
        ws.on("open", () => {
          ws.close();
          resolve(true);
        });
        ws.on("error", () => resolve(false));
        ws.on("unexpected-response", () => resolve(false));
      });
    expect(await open({ "x-cw-secret": secret })).toBe(true);
    expect(await open({})).toBe(false);
    expect(await open({}, `?token=${token}`)).toBe(false);
    expect(await open({ "x-cw-secret": token })).toBe(false);
  });

  it("only a loopback caller with the secret passes", () => {
    const req = (addr: string | undefined, secret?: string): never =>
      ({ socket: { remoteAddress: addr }, headers: secret === undefined ? {} : { "x-cw-secret": secret } }) as never;
    expect(rpcAuthOk(req("127.0.0.1", "k"), "k")).toBe(true);
    expect(rpcAuthOk(req("::1", "k"), "k")).toBe(true);
    expect(rpcAuthOk(req("::ffff:127.0.0.1", "k"), "k")).toBe(true);
    expect(rpcAuthOk(req("192.168.1.20", "k"), "k")).toBe(false);
    expect(rpcAuthOk(req(undefined, "k"), "k")).toBe(false);
    expect(rpcAuthOk(req("127.0.0.1"), "k")).toBe(false);
    expect(rpcAuthOk(req("127.0.0.1", "kk"), "k")).toBe(false);
  });

  it("runs a tool in a per-follower session and returns its result", async () => {
    const { port, secret, services, host } = await startHost();
    const hostInfo = info({ port, rpcSecret: secret });
    const open = await rpcPost(hostInfo, { tool: "open_canvas", args: { doc: "shared" }, client: { name: "Claude Desktop", sessionId: "f1" } });
    expect(open.isError).toBeUndefined();
    expect(JSON.parse((open.content[0] as { text: string }).text).doc).toBe("shared");
    expect(host.has("shared")).toBe(true);
    // a second follower has its own active doc
    const other = await rpcPost(hostInfo, { tool: "read_canvas", args: {}, client: { name: "Cursor", sessionId: "f2" } });
    expect(other.isError).toBe(true);
    // after a host change the follower names its canvas again
    const again = await rpcPost(hostInfo, { tool: "read_canvas", args: {}, client: { name: "Cursor", sessionId: "f3", activeDoc: "shared" } });
    expect(again.isError).toBeUndefined();
    expect(await rpcPost(hostInfo, { tool: "nope", args: {}, client: { name: "x", sessionId: "f4" } })).toMatchObject({ isError: true });
    expect(services.registered).toEqual([]);
  });

  it("registers followers on /ctl and names the oldest as successor", async () => {
    const { port, secret, services } = await startHost();
    const connect = (pid: number, startedAt: number): Promise<{ ws: WebSocket; got: Array<Record<string, unknown>> }> =>
      new Promise((resolve) => {
        const got: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ctl`, { headers: { "x-cw-secret": secret } });
        ws.on("message", (raw) => got.push(JSON.parse(raw.toString())));
        ws.on("open", () => {
          ws.send(JSON.stringify({ type: "hello", pid, startedAt, sessionId: `s${pid}`, clientName: "x" }));
          resolve({ ws, got });
        });
        closers.push(() => ws.close());
      });
    // pid 1 (init) is always alive; the test processes use it as a stand-in for live followers
    const a = await connect(process.ppid, 200);
    const b = await connect(1, 100);
    for (let i = 0; i < 50 && services.registered.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    expect(services.registered).toHaveLength(2);
    expect(await services.handover()).toBe(1);
    for (let i = 0; i < 50 && (a.got.length === 0 || b.got.length === 0); i++) await new Promise((r) => setTimeout(r, 20));
    expect(a.got).toEqual([{ type: "handover", to: 1 }]);
    expect(b.got).toEqual([{ type: "handover", to: 1 }]);
  });

  it("names the successor picked before the drain, and re-picks once when it left (finding 4)", async () => {
    const { port, secret, services } = await startHost();
    const connect = (pid: number, startedAt: number): Promise<{ ws: WebSocket; got: Array<Record<string, unknown>> }> =>
      new Promise((resolve) => {
        const got: Array<Record<string, unknown>> = [];
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ctl`, { headers: { "x-cw-secret": secret } });
        ws.on("message", (raw) => got.push(JSON.parse(raw.toString())));
        ws.on("open", () => {
          ws.send(JSON.stringify({ type: "hello", pid, startedAt, sessionId: `s${pid}`, clientName: "x" }));
          resolve({ ws, got });
        });
        closers.push(() => ws.close());
      });
    const a = await connect(process.ppid, 200);
    const b = await connect(1, 100);
    for (let i = 0; i < 50 && services.registered.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    // an older follower joined during the drain, but the one picked first stays the choice
    expect(await services.handover(process.ppid)).toBe(process.ppid);
    for (let i = 0; i < 50 && (a.got.length === 0 || b.got.length === 0); i++) await new Promise((r) => setTimeout(r, 20));
    expect(a.got).toEqual([{ type: "handover", to: process.ppid }]);
    expect(b.got).toEqual([{ type: "handover", to: process.ppid }]);
    // the picked successor disconnected: one new pick, and that pid is returned (host.json is kept for it)
    a.ws.close();
    for (let i = 0; i < 50 && services.registered.length > 1; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await services.handover(process.ppid)).toBe(1);
    // nobody left: undefined, so host.json may go
    b.ws.close();
    for (let i = 0; i < 50 && services.registered.length > 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(await services.handover(1)).toBeUndefined();
  });
});

// --- security review fixes ---

const OLD = new Date(Date.now() - 60_000);

describe("stale lock under a reused pid (finding 4)", () => {
  // process.ppid is a live pid that is no cw host
  it("a pid that started AFTER the lock was written is stale, one that started before is live (finding 2)", async () => {
    const home = tmp();
    const lock = join(home, "host.lock");
    writeFileSync(lock, String(process.ppid));
    const written = statSync(lock).mtimeMs;
    expect(await staleLockPid(home, { startMs: () => written - 60_000 })).toBeUndefined(); // started before: the holder
    expect(await staleLockPid(home, { startMs: () => written + 1000 })).toBeUndefined(); // within the 2 s slack
    expect(await staleLockPid(home, { startMs: () => written + 5000 })).toBe(process.ppid); // started after: a reused pid
    expect(await staleLockPid(home, { startMs: () => undefined })).toBeUndefined(); // unknown start time: live
    expect(await staleLockPid(home, { startMs: () => written + 5000, isAlive: () => false })).toBeUndefined(); // dead: takeLock handles it
    // a live host with a slow /ctl handshake and no host.json is never stale by silence
    utimesSync(lock, OLD, OLD);
    expect(await staleLockPid(home, { startMs: () => OLD.getTime() - 60_000 })).toBeUndefined();
    // the real start time of a live process is before a lock it wrote now
    expect(processStartMs(process.pid)).toBeLessThan(Date.now() + 2000);
    expect(processStartMs(process.pid)).toBeGreaterThan(Date.now() - 24 * 3600_000);
    writeFileSync(lock, String(process.ppid));
    expect(await staleLockPid(home)).toBeUndefined(); // the real parent started before this lock
    // without the verdict the live pid keeps the lock; with it the lock is taken
    expect(takeLock(lock)).toBe(false);
    expect(takeLock(lock, { stalePid: process.ppid })).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
  });

  it("a failed store open gives the stale holder's pid back and returns no store (finding 2b)", () => {
    const home = tmp();
    const lock = join(home, "host.lock");
    const first = Store.tryOpen({ home })!; // holds cw.db exclusively
    closers.push(() => first.close());
    writeFileSync(lock, String(process.ppid)); // pretend the lock names another (live) pid
    const second = Store.tryOpen({ home, stalePid: process.ppid }); // takes the lock, "database is locked", gives it back
    expect(second).toBeUndefined();
    expect(readFileSync(lock, "utf8")).toBe(String(process.ppid));
  });

  it("Store.tryOpen takes over only with the verdict", () => {
    const home = tmp();
    const lock = join(home, "host.lock");
    writeFileSync(lock, String(process.ppid));
    expect(Store.tryOpen({ home })).toBeUndefined();
    const store = Store.tryOpen({ home, stalePid: process.ppid });
    expect(store).toBeDefined();
    store!.close();
  });
});

describe("one host after a takeover race (finding 6)", () => {
  it("is not the host when the lock names another pid right after takeLock", () => {
    const home = tmp();
    const lock = join(home, "host.lock");
    const other = String(process.ppid);
    const store = Store.tryOpen({ home, hooks: { afterLock: () => writeFileSync(lock, other) } });
    expect(store).toBeUndefined();
    expect(readFileSync(lock, "utf8")).toBe(other); // the other's lock is untouched
  });

  it("closes again when the lock moved while the store opened, and leaves the other lock alone", () => {
    const home = tmp();
    const lock = join(home, "host.lock");
    const other = String(process.ppid);
    const store = Store.tryOpen({ home, hooks: { afterOpen: () => writeFileSync(lock, other) } });
    expect(store).toBeUndefined();
    expect(readFileSync(lock, "utf8")).toBe(other);
    // the db file is free again
    new DatabaseSync(join(home, "cw.db")).close();
  });

  it("the real store holds the db file exclusively (backstop)", () => {
    const home = tmp();
    const store = Store.tryOpen({ home })!;
    closers.push(() => store.close());
    const second = new DatabaseSync(join(home, "cw.db"));
    try {
      expect(() => second.prepare("SELECT count(*) FROM sqlite_master").get()).toThrow(/locked|busy/i);
    } finally {
      second.close();
    }
  });
});

describe.skipIf(process.platform === "win32")("home and host.json ownership (finding 7)", () => {
  it("a data dir open to group/other is closed to 0700 when we own it", () => {
    const home = tmp();
    chmodSync(home, 0o755);
    secureHome(home);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    const store = Store.tryOpen({ home })!;
    store.close();
  });

  it("host.json that group/other can read or write is not trusted", () => {
    const home = tmp();
    writeHostInfo(home, info());
    expect(readHostInfo(home)).toBeDefined();
    chmodSync(hostFile(home), 0o644);
    expect(readHostInfo(home)).toBeUndefined();
    chmodSync(hostFile(home), 0o620);
    expect(readHostInfo(home)).toBeUndefined();
    chmodSync(hostFile(home), 0o600);
    expect(readHostInfo(home)).toBeDefined();
  });

  it("a fresh start makes a new token and secret; it does not take them from an old host.json", async () => {
    const home = tmp();
    writeFileSync(join(home, "host.lock"), "2147483000"); // a crashed host
    writeHostInfo(home, info({ pid: 2147483000, token: "old-token", rpcSecret: "old-secret" }));
    const node = new CwNode({ home, port: 0, bindHost: "127.0.0.1" });
    closers.push(() => node.shutdown());
    await node.start();
    expect(node.role).toBe("host");
    const now = readHostInfo(home)!;
    expect(now.pid).toBe(process.pid);
    expect(now.token).not.toBe("old-token");
    expect(now.rpcSecret).not.toBe("old-secret");
  });
});

describe("handover drains /rpc (finding 5)", () => {
  it("refuses new calls with 503 and waits for the running ones", async () => {
    const secret = "s".repeat(43);
    let host!: DocHost;
    const services = new HostServices(() => host, secret);
    host = new DocHost({ port: 0, bindHost: "127.0.0.1", token: "t".repeat(32), rpc: services.routes() });
    closers.push(() => host.close());
    const http = await host.ensureServer();
    const hi = info({ port: http.port, rpcSecret: secret });
    const client = { name: "t", sessionId: "d1" };
    await rpcPost(hi, { tool: "open_canvas", args: { doc: "drain" }, client });

    const running = rpcPost(hi, { tool: "wait_for_comments", args: { timeout_s: 1 }, client });
    await new Promise((r) => setTimeout(r, 150));
    const t0 = Date.now();
    await services.drain(5000);
    expect(Date.now() - t0).toBeGreaterThan(400); // waited for the call
    const result = await running;
    expect(result.isError).toBeUndefined(); // and it was answered, not cut

    await expect(rpcPost(hi, { tool: "read_canvas", args: {}, client })).rejects.toMatchObject({ code: "EHANDOVER" });
  });

  it("gives up waiting after the limit", async () => {
    const secret = "s".repeat(43);
    let host!: DocHost;
    const services = new HostServices(() => host, secret);
    host = new DocHost({ port: 0, bindHost: "127.0.0.1", token: "t".repeat(32), rpc: services.routes() });
    closers.push(() => host.close());
    const http = await host.ensureServer();
    const hi = info({ port: http.port, rpcSecret: secret });
    const client = { name: "t", sessionId: "d2" };
    await rpcPost(hi, { tool: "open_canvas", args: { doc: "drain2" }, client });
    const running = rpcPost(hi, { tool: "wait_for_comments", args: { timeout_s: 2 }, client }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    await services.drain(200);
    expect(Date.now() - t0).toBeLessThan(1000);
    await running;
  });
});

// --- real processes: follower proxy, graceful handover, crash takeover ---

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const built = existsSync(CLI);

interface Proc {
  client: Client;
  transport: StdioClientTransport;
  call(name: string, args?: Record<string, unknown>): Promise<Record<string, any>>;
}

async function spawnCw(home: string): Promise<Proc> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "mcp"],
    env: { ...getDefaultEnvironment(), CW_NO_OPEN: "1", CW_HOME: home },
    stderr: "ignore",
  });
  const client = new Client({ name: "handover-test", version: "0.0.0" });
  await client.connect(transport);
  closers.push(() => client.close());
  const call: Proc["call"] = async (name, args = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
    expect(res.isError ?? false, res.content[0]?.text).toBe(false);
    return JSON.parse(res.content[0]!.text) as Record<string, any>;
  };
  return { client, transport, call };
}

async function until<T>(fn: () => T | undefined | Promise<T | undefined>, ms = 15000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await Promise.resolve()
      .then(fn)
      .catch(() => undefined);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!built)("two cw processes on one home", () => {
  it("follows the host, hands over gracefully and recovers from a crash", async () => {
    const home = tmp();
    mkdirSync(home, { recursive: true });
    const a = await spawnCw(home);
    const openA = await a.call("open_canvas", { doc: "ho" });
    const hostA = readHostInfo(home)!;
    expect(hostA.pid).toBe(a.transport.pid);
    expect(statSync(hostFile(home)).mode & 0o777).toBe(0o600);
    expect(openA.url).toContain(`:${hostA.port}/`);
    expect(openA.url).toContain(`token=${hostA.token}`);

    // the second process is a follower: same URL, its tools run on the host
    const b = await spawnCw(home);
    const openB = await b.call("open_canvas", { doc: "ho" });
    expect(openB.url).toBe(openA.url);
    expect(readHostInfo(home)!.pid).toBe(a.transport.pid);
    const read = await b.call("read_canvas", {});
    expect(read.base).toBeDefined();
    expect((await a.call("get_context", {})).warning).toBeUndefined();
    const c = await spawnCw(home);
    await c.call("open_canvas", { doc: "ho" });

    // graceful: A exits, B (the oldest follower) is the host on the same port with the same token
    await a.client.close();
    const hostB = await until(() => {
      const h = liveHostInfo(home);
      return h && h.pid === b.transport.pid ? h : undefined;
    });
    expect(hostB.port).toBe(hostA.port);
    expect(hostB.token).toBe(hostA.token);
    expect(hostB.rpcSecret).toBe(hostA.rpcSecret);
    const again = await until(async () => {
      try {
        return await c.call("open_canvas", { doc: "ho" });
      } catch {
        return undefined;
      }
    });
    expect(again.url).toBe(openA.url);
    expect((await b.call("read_canvas", {})).base).toBeDefined();

    // crash: B is killed, C wins the lock
    process.kill(b.transport.pid!, "SIGKILL");
    const hostC = await until(() => {
      const h = liveHostInfo(home);
      return h && h.pid === c.transport.pid ? h : undefined;
    }, 20000);
    expect(hostC.token).toBe(hostA.token);
    expect((await c.call("read_canvas", {})).base).toBeDefined();

    // last process out: no host.json is left behind
    await c.client.close();
    await until(() => (existsSync(hostFile(home)) ? undefined : true));
    expect(existsSync(join(home, "host.lock"))).toBe(false);
  }, 60000);
});
