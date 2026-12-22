import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, join, normalize, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { listenOnFreePort } from "./port.js";

/** What the HTTP layer needs from the doc host. */
export interface SyncTarget {
  has(docId: string): boolean;
  connect(ws: WebSocket, req: IncomingMessage, docId: string): void;
}

/** Answers a request under `/api/` (the token was checked already); `path` is the cleaned request path. */
export type ApiHandler = (req: IncomingMessage, res: ServerResponse, url: URL, path: string) => Promise<void>;

export interface HttpOptions {
  target: SyncTarget;
  /** JSON API under `/api/` (history, undo, export; plan M5 section 2) */
  api?: ApiHandler;
  /** directory with the built web app (index.html at its root) */
  webRoot?: string;
  /** D64: all interfaces (`0.0.0.0`) by default; the token is still required */
  bindHost?: string;
  /** preferred port; the next free one is used when taken (D60) */
  port: number;
  token?: string;
  /** process-to-process channel (D19): `/rpc` and `/ctl`, loopback + `x-cw-secret` only */
  rpc?: RpcRoutes;
  /** keep trying the preferred port this long on EADDRINUSE before taking the next free one (handover successor) */
  retryPortMs?: number;
}

export interface RpcRoutes {
  /** the separate secret of the process-to-process channel; never accepted on browser routes */
  secret: string;
  /** `POST /rpc` (already authenticated) */
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** `WS /ctl` (already authenticated) */
  ctl(ws: WebSocket, req: IncomingMessage): void;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** The caller of `/rpc` and `/ctl`: a loopback socket that sends `x-cw-secret` = `secret` (constant-time compare). */
export function rpcAuthOk(req: IncomingMessage, secret: string): boolean {
  if (!LOOPBACK.has(req.socket.remoteAddress ?? "")) return false;
  const given = req.headers["x-cw-secret"];
  return typeof given === "string" && tokenOk(given, secret);
}

export interface RunningHttp {
  server: Server;
  host: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

/** Default location of the built web app: `dist/web`, next to `dist/server`. */
export function defaultWebRoot(): string {
  return process.env.CW_WEB_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "web");
}

export function newToken(): string {
  return randomBytes(24).toString("base64url");
}

/** Headers on every response of both listeners: the token in the URL must not leak through Referer or be sniffed. */
export function securityHeaders(res: ServerResponse): void {
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-content-type-options", "nosniff");
}

export function tokenOk(given: string | null, expected: string): boolean {
  if (given === null) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/** Paths loaded by index.html without the query string. */
export function isPublicAsset(pathname: string): boolean {
  return pathname.startsWith("/assets/") || pathname.startsWith("/iw/");
}

export function plain(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}

/**
 * Decoded, normalised request path (`/assets/..%2findex.html` becomes `/index.html`). Everything
 * after this (the token check, the file lookup) uses this one path. undefined: malformed, a NUL
 * byte, or it climbs out of the web root.
 */
export function cleanPath(pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const norm = posix.normalize(decoded.startsWith("/") ? decoded : `/${decoded}`);
  if (norm === "/.." || norm.startsWith("/../")) return undefined;
  return norm;
}

async function fileIn(root: string, pathname: string): Promise<string | undefined> {
  const full = normalize(join(root, pathname));
  if (full !== root && !full.startsWith(root + sep)) return undefined;
  try {
    const s = await stat(full);
    return s.isFile() ? full : undefined;
  } catch {
    return undefined;
  }
}

export async function serveStatic(root: string, pathname: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let file = await fileIn(root, pathname === "/" ? "/index.html" : pathname);
  if (!file) {
    // assets that do not exist are a 404; any other unknown path is the app
    if (isPublicAsset(pathname)) return plain(res, 404, "not found");
    file = await fileIn(root, "/index.html");
    if (!file) return plain(res, 503, "web app not built (dist/web/index.html missing)");
  }
  const body = await readFile(file);
  res.writeHead(200, {
    "content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
    "content-length": body.length,
    "cache-control": "no-store",
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

export function refuseUpgrade(socket: import("node:stream").Duplex, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** HTTP + WebSocket server. Every request needs the token, except `/assets/**` and `/iw/**`. */
export async function startHttp(opts: HttpOptions): Promise<RunningHttp> {
  const host = opts.bindHost ?? "0.0.0.0";
  const token = opts.token ?? newToken();
  const root = resolve(opts.webRoot ?? defaultWebRoot());

  const server = createServer((req, res) => {
    void (async () => {
      try {
        securityHeaders(res);
        const url = new URL(req.url ?? "/", "http://localhost");
        const path = cleanPath(url.pathname);
        if (path === undefined) return plain(res, 403, "forbidden");
        if (path === "/rpc" || path === "/ctl") {
          // not a browser route: the browser token is ignored here, only loopback + the rpc secret count
          if (!opts.rpc || !rpcAuthOk(req, opts.rpc.secret)) return plain(res, 403, "forbidden");
          if (path === "/rpc" && req.method === "POST") return await opts.rpc.handle(req, res);
          return plain(res, 405, "method not allowed");
        }
        if (opts.api && path.startsWith("/api/")) {
          // same token rule as the static files; the API decides which methods it takes
          if (!tokenOk(url.searchParams.get("token"), token)) return plain(res, 403, "forbidden");
          return await opts.api(req, res, url, path);
        }
        if (req.method !== "GET" && req.method !== "HEAD") return plain(res, 405, "method not allowed");
        if (!isPublicAsset(path) && !tokenOk(url.searchParams.get("token"), token)) {
          return plain(res, 403, "forbidden");
        }
        await serveStatic(root, path, req, res);
      } catch (e) {
        process.stderr.write(`cw: http error: ${String(e)}\n`);
        if (!res.headersSent) plain(res, 500, "server error");
        else res.destroy();
      }
    })();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return refuseUpgrade(socket, 400, "Bad Request");
    }
    if (url.pathname === "/ctl") {
      if (!opts.rpc || !rpcAuthOk(req, opts.rpc.secret)) return refuseUpgrade(socket, 403, "Forbidden");
      const rpc = opts.rpc;
      return wss.handleUpgrade(req, socket, head, (ws) => rpc.ctl(ws, req));
    }
    if (!tokenOk(url.searchParams.get("token"), token)) return refuseUpgrade(socket, 403, "Forbidden");
    const m =/^\/sync\/([^/]+)$/.exec(url.pathname);
    if (!m) return refuseUpgrade(socket, 404, "Not Found");
    let docId: string;
    try {
      docId = decodeURIComponent(m[1]!);
    } catch {
      return refuseUpgrade(socket, 400, "Bad Request");
    }
    if (!opts.target.has(docId)) return refuseUpgrade(socket, 404, "Not Found");
    wss.handleUpgrade(req, socket, head, (ws) => opts.target.connect(ws, req, docId));
  });

  const port = await listenOnFreePort(server, host, opts.port, 100, opts.retryPortMs);

  return {
    server,
    host,
    port,
    token,
    close: () =>
      new Promise<void>((done) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}
