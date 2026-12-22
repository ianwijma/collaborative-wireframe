import type { IncomingMessage, ServerResponse } from "node:http";
import { checkpoint, history, HistoryError, preview, redo, restore, undo, type RestoreSource } from "../history/engine.js";
import { extensionOf, renderExport, type ExportFormat } from "../iw/export.js";
import { resolveTarget } from "../mcp/context.js";
import { slugOf } from "../mcp/tools/export.js";
import { listParts, listScreens } from "../model/structure.js";
import type { DocHost } from "./host.js";
import type { ApiHandler } from "./http.js";
import { listNet, ShareError } from "./share.js";

/** JSON API for the web app (plan M5 section 2). The token is checked by the HTTP layer. */
const ROUTE = /^\/api\/docs\/([^/]+)\/(history|undo|redo|checkpoint|preview|restore|export|mirror)$/;
const GET_ACTIONS = new Set(["history", "preview", "export"]);
const USER_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_BODY = 64 * 1024;

function send(res: ServerResponse, status: number, body: string | Buffer, headers: Record<string, string | number>): void {
  res.writeHead(status, { "cache-control": "no-store", "content-length": Buffer.byteLength(body), ...headers });
  res.end(body);
}

function json(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, JSON.stringify(value), { "content-type": "application/json; charset=utf-8" });
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const b = c as Buffer;
    size += b.length;
    if (size > MAX_BODY) throw new HistoryError("request body too large", 413);
    chunks.push(b);
  }
  if (size === 0) return {};
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HistoryError("the body is not JSON");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new HistoryError("the body must be a JSON object");
  return v as Record<string, unknown>;
}

function userOf(v: unknown): string {
  if (typeof v !== "string" || !USER_ID.test(v)) throw new HistoryError("`user` must be a user id (letters, digits, . _ -)");
  return v;
}

function strOf(v: unknown, name: string): string {
  if (typeof v !== "string" || v === "") throw new HistoryError(`\`${name}\` is required`);
  return v;
}

/** `entry` (number) or `checkpoint` (id), exactly one. */
function sourceOf(entry: unknown, cp: unknown): RestoreSource {
  const hasEntry = entry !== undefined && entry !== null && entry !== "";
  const hasCp = cp !== undefined && cp !== null && cp !== "";
  if (hasEntry === hasCp) throw new HistoryError("pass exactly one of `entry` or `checkpoint`");
  if (hasCp) return { checkpoint: strOf(cp, "checkpoint") };
  const n = typeof entry === "number" ? entry : Number(entry);
  if (!Number.isInteger(n) || n < 1) throw new HistoryError("`entry` must be an entry number");
  return { entry: n };
}

/** `/api/share`, `/api/share/start`, `/api/share/stop`, `/api/net` (main token only; the public listener has none of these). */
async function shareRoute(host: DocHost, req: IncomingMessage, res: ServerResponse, url: URL, path: string): Promise<void> {
  const method = req.method === "HEAD" ? "GET" : req.method;
  const want = path === "/api/share" || path === "/api/net" ? "GET" : "POST";
  if (method !== want) {
    res.setHeader("allow", want === "GET" ? "GET, HEAD" : "POST");
    return json(res, 405, { ok: false, error: "method not allowed" });
  }
  try {
    if (path === "/api/share") return json(res, 200, host.share.status());
    if (path === "/api/net") {
      const http = host.running;
      if (!http) return json(res, 503, { ok: false, error: "server not running" });
      const doc = url.searchParams.get("doc") ?? undefined;
      return json(res, 200, listNet(http, doc, host.share.dnsName));
    }
    if (path === "/api/share/stop") return json(res, 200, await host.share.stop("user"));
    const b = await readBody(req);
    return json(res, 200, await host.share.start(strOf(b.doc, "doc")));
  } catch (e) {
    if (e instanceof HistoryError) return json(res, e.status, { ok: false, error: e.message });
    if (e instanceof ShareError) return json(res, e.status, { ok: false, error: e.message });
    process.stderr.write(`cw: share error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    return json(res, 500, { ok: false, error: "server error" });
  }
}

export function createApi(host: DocHost): ApiHandler {
  return async (req, res, url, path) => {
    if (path === "/api/share" || path === "/api/net" || path === "/api/share/start" || path === "/api/share/stop") {
      return shareRoute(host, req, res, url, path);
    }
    const m = ROUTE.exec(path);
    if (!m) return json(res, 404, { ok: false, error: "not found" });
    const name = m[1]!;
    const action = m[2]!;
    const wantGet = GET_ACTIONS.has(action);
    const method = req.method === "HEAD" ? "GET" : req.method;
    if (method !== (wantGet ? "GET" : "POST")) {
      res.setHeader("allow", wantGet ? "GET, HEAD" : "POST");
      return json(res, 405, { ok: false, error: "method not allowed" });
    }
    const doc = host.get(name);
    if (!doc) return json(res, 404, { ok: false, error: `unknown doc "${name}"` });
    const q = url.searchParams;
    try {
      switch (action) {
        case "history": {
          const user = q.get("user");
          return json(res, 200, history(host, name, user === null ? {} : { user: userOf(user) }));
        }
        case "undo": {
          const b = await readBody(req);
          const target = b.target === undefined ? "self" : b.target;
          if (target !== "self" && target !== "llm") throw new HistoryError('`target` must be "self" or "llm"');
          const r = undo(host, name, { author: `human:${userOf(b.user)}`, target });
          return json(res, 200, { ok: r.ok, ...(r.entry !== undefined ? { entry: r.entry } : {}), ...(r.summary !== undefined ? { summary: r.summary } : {}), skipped: r.skipped });
        }
        case "redo": {
          const b = await readBody(req);
          const r = redo(host, name, { author: `human:${userOf(b.user)}` });
          return json(res, 200, { ok: r.ok, ...(r.entry !== undefined ? { entry: r.entry } : {}), ...(r.summary !== undefined ? { summary: r.summary } : {}), skipped: r.skipped });
        }
        case "checkpoint": {
          const b = await readBody(req);
          const author = `human:${userOf(b.user)}`;
          const given = typeof b.name === "string" ? b.name : undefined;
          const r = checkpoint(host, name, { author, ...(given !== undefined ? { name: given } : {}) });
          return json(res, 200, { id: r.id });
        }
        case "preview": {
          const source = sourceOf(q.get("entry") ?? undefined, q.get("checkpoint") ?? undefined);
          return json(res, 200, preview(host, name, { source, screen: strOf(q.get("screen") ?? undefined, "screen"), variant: strOf(q.get("variant") ?? undefined, "variant") }));
        }
        case "restore": {
          const b = await readBody(req);
          const source = sourceOf(b.entry, b.checkpoint);
          const author = `human:${userOf(b.user)}`;
          const r = restore(host, name, { author, source, containers: [{ screen: strOf(b.screen, "screen"), variant: strOf(b.variant, "variant") }] });
          return json(res, 200, { ok: true, changed: r.changed });
        }
        case "export": {
          const format = q.get("format");
          if (format !== "svg" && format !== "png" && format !== "wf") throw new HistoryError("`format` must be svg, png or wf");
          const t = resolveTarget(doc, q.get("screen") ?? undefined, q.get("variant") ?? undefined);
          const r = renderExport(doc.ydoc, t.screenId, t.variantId, format as ExportFormat);
          const file = `${fileBase(doc.ydoc, t.screenId, t.variantId, t.partId)}.${extensionOf(format)}`;
          const headers = { "content-type": r.mime, "content-disposition": `attachment; filename="${file}"` };
          if (req.method === "HEAD") {
            res.writeHead(200, { "cache-control": "no-store", "content-length": r.data.length, ...headers });
            return void res.end();
          }
          return send(res, 200, r.data, headers);
        }
        default: {
          // mirror
          const b = await readBody(req);
          const user = userOf(b.user);
          const file = strOf(b.path, "path");
          if (b.action === "import") {
            const r = doc.importMirror(file, user, b.force === true);
            return json(res, 200, r);
          }
          if (b.action === "ignore") return json(res, 200, { ok: doc.ignoreMirror(file) });
          throw new HistoryError('`action` must be "import" or "ignore"');
        }
      }
    } catch (e) {
      if (e instanceof HistoryError) return json(res, e.status, { ok: false, error: e.message, ...(action === "restore" ? { changed: 0 } : {}) });
      // an unknown screen or variant of the export or preview
      if (e instanceof Error && /^unknown (screen|variant|part)/.test(e.message)) return json(res, 404, { ok: false, error: e.message });
      process.stderr.write(`cw: api error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      return json(res, 500, { ok: false, error: "server error" });
    }
  };
}

/** `<screen-name>` or `<screen-name>.<variant-name>` (a part: its name) as a file name. */
function fileBase(ydoc: Parameters<typeof listScreens>[0], screenId: string, variantId: string, partId: string | undefined): string {
  if (partId !== undefined) return slugOf(listParts(ydoc).find((p) => p.id === partId)?.name ?? partId);
  const screen = listScreens(ydoc).find((s) => s.id === screenId);
  const base = slugOf(screen?.name ?? screenId);
  const variant = screen?.variants.find((v) => v.id === variantId);
  return variant && variant.id !== screen?.main ? `${base}.${slugOf(variant.name)}` : base;
}
