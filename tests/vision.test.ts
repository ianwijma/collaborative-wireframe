import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";
import * as Y from "yjs";
import { renderExport } from "../src/iw/export.js";
import { cropPng, decodePng, encodePng, pngSize } from "../src/iw/png-crop.js";
import { McpContent } from "../src/mcp/content.js";
import { createContext, createMcpServer } from "../src/mcp/server.js";
import { editElements } from "../src/mcp/tools/edit-elements.js";
import { exportTool } from "../src/mcp/tools/export.js";
import { manageScreens } from "../src/mcp/tools/manage-screens.js";
import { openCanvas } from "../src/mcp/tools/open-canvas.js";
import { readCanvas, readCanvasTool } from "../src/mcp/tools/read-canvas.js";
import type { ToolContext } from "../src/mcp/context.js";
import { createComment } from "../src/model/comments.js";

const cleanup: Array<() => Promise<void> | void> = [];
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

beforeAll(() => {
  process.env.CW_NO_OPEN = "1";
});

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

async function open(): Promise<{ ctx: ToolContext; screen: string; ydoc: Y.Doc }> {
  const ctx = createContext({ port: 0 });
  cleanup.push(() => ctx.host.close());
  await openCanvas(ctx, {});
  return { ctx, screen: readCanvas(ctx, {}).screen, ydoc: ctx.host.get("default")!.ydoc };
}

/** A temp dir inside `<CW_HOME>/exports` (the only place besides the cwd that the export tool writes to). */
function tmp(): string {
  const home = mkdtempSync(join(tmpdir(), "cw-vision-"));
  const before = process.env.CW_HOME;
  process.env.CW_HOME = home;
  mkdirSync(join(home, "exports"), { recursive: true });
  cleanup.push(() => {
    if (before === undefined) delete process.env.CW_HOME;
    else process.env.CW_HOME = before;
    rmSync(home, { recursive: true, force: true });
  });
  return join(home, "exports");
}

function addButton(ctx: ToolContext, screen: string, x = 100, y = 100, w = 120, h = 44): string {
  const res = editElements(ctx, {
    screen,
    base: readCanvas(ctx, {}).base,
    summary: "button",
    ops: [{ op: "add", type: "btn", x, y, w, h, props: { label: "Go" } }],
  });
  return res.newIds[0]!;
}

function fakeHuman(ctx: ToolContext, selection: string[]): void {
  const aw = new Awareness(new Y.Doc());
  aw.setLocalState({
    user: { id: "u-ana", name: "Ana", color: "#2563eb", kind: "human" },
    screen: readCanvas(ctx, {}).screen,
    variant: "main",
    selection,
    cursor: null,
    dragging: null,
  });
  applyAwarenessUpdate(ctx.host.get("default")!.sync.awareness, encodeAwarenessUpdate(aw, [aw.clientID]), "test");
  cleanup.push(() => aw.destroy());
}

type Block = McpContent["content"][number];
const image = (c: McpContent): Extract<Block, { type: "image" }> => c.content.find((b) => b.type === "image") as Extract<Block, { type: "image" }>;
const meta = (c: McpContent): Record<string, unknown> => JSON.parse((c.content.find((b) => b.type === "text") as Extract<Block, { type: "text" }>).text);
const bytes = (c: McpContent): Buffer => Buffer.from(image(c).data, "base64");

function asContent(r: unknown): McpContent {
  expect(r).toBeInstanceOf(McpContent);
  return r as McpContent;
}

describe("png-crop", () => {
  it("encodes what it decodes and crops pixels", () => {
    const data = new Uint8Array(4 * 3 * 4);
    for (let i = 0; i < 12; i++) data.set([i * 10, 5, 7, 255], i * 4);
    const png = encodePng({ width: 4, height: 3, data });
    expect([...png.subarray(0, 8)]).toEqual(PNG_SIG);
    expect(pngSize(png)).toEqual({ w: 4, h: 3 });
    expect(decodePng(png).data).toEqual(data);
    const c = cropPng(png, { x: 1, y: 1, w: 2, h: 2 });
    const d = decodePng(c.png);
    expect([d.width, d.height]).toEqual([2, 2]);
    expect([...d.data.subarray(0, 4)]).toEqual([50, 5, 7, 255]);
    // out-of-range rects clamp
    expect(pngSize(cropPng(png, { x: -5, y: -5, w: 100, h: 100 }).png)).toEqual({ w: 4, h: 3 });
  });
});

describe("read_canvas png / svg", () => {
  it("png: image content with a PNG of the whole canvas plus a text block", async () => {
    const { ctx, screen } = await open();
    addButton(ctx, screen);
    const c = asContent(readCanvasTool(ctx, { format: "png" }));
    expect(image(c).mimeType).toBe("image/png");
    const png = bytes(c);
    expect([...png.subarray(0, 8)]).toEqual(PNG_SIG);
    const size = pngSize(png);
    // IW draws the 390x844 phone inside a margin
    expect(size.w).toBeGreaterThanOrEqual(390);
    expect(size.h).toBeGreaterThanOrEqual(844);
    const m = meta(c);
    expect(m).toMatchObject({ screen, variant: "main", base: 1, size: { w: size.w, h: size.h } });
    expect(m.crop).toBeUndefined();
  });

  it("png scope selection crops to the bounding box + 16 px (scale 2 below 200 px)", async () => {
    const { ctx, screen } = await open();
    const id = addButton(ctx, screen, 100, 100, 120, 44);
    fakeHuman(ctx, [id.split("/")[2]!]);
    const c = asContent(readCanvasTool(ctx, { format: "png", scope: "selection" }));
    expect(meta(c).crop).toEqual({ x: 84, y: 84, w: 152, h: 76 });
    expect(pngSize(bytes(c))).toEqual({ w: 304, h: 152 });
    // the crop is not a blank page: the button is drawn in it
    const px = decodePng(bytes(c)).data;
    const first = [...px.subarray(0, 4)];
    let differs = false;
    for (let i = 0; i < px.length; i += 4) if (px[i] !== first[0] || px[i + 1] !== first[1] || px[i + 2] !== first[2]) differs = true;
    expect(differs).toBe(true);
  });

  it("png crop of a larger area stays at scale 1", async () => {
    const { ctx, screen } = await open();
    const id = addButton(ctx, screen, 20, 20, 300, 200);
    fakeHuman(ctx, [id.split("/")[2]!]);
    const c = asContent(readCanvasTool(ctx, { format: "png", scope: "selection" }));
    expect(meta(c).crop).toEqual({ x: 4, y: 4, w: 332, h: 232 });
    expect(pngSize(bytes(c))).toEqual({ w: 332, h: 232 });
  });

  it("svg scope selection rewrites the root viewBox, width and height", async () => {
    const { ctx, screen } = await open();
    const id = addButton(ctx, screen, 100, 100, 120, 44);
    fakeHuman(ctx, [id.split("/")[2]!]);
    const c = asContent(readCanvasTool(ctx, { format: "svg", scope: "selection" }));
    const m = meta(c) as { svg: string; crop: unknown; size: unknown };
    expect(m.crop).toEqual({ x: 84, y: 84, w: 152, h: 76 });
    expect(m.size).toEqual({ w: 152, h: 76 });
    const root = /<svg\b[^>]*>/.exec(m.svg)![0];
    // 20 px IW margin around the canvas
    expect(root).toContain('viewBox="104 104 152 76"');
    expect(root).toContain('width="152"');
    expect(root).toContain('height="76"');
    expect(root.match(/width=/g)).toHaveLength(1);
  });

  it("scope {comment} crops to the marked area plus its anchored elements", async () => {
    const { ctx, screen } = await open();
    const id = addButton(ctx, screen, 100, 100, 120, 44);
    const doc = ctx.host.get("default")!;
    const cid = createComment(
      doc.ydoc,
      { screen, variant: "main", region: { x: 90, y: 90, w: 50, h: 30 }, elementIds: [], author: { id: "u-ana", name: "Ana", kind: "human" }, body: "bigger" },
      "human:ana",
    );
    const c = asContent(readCanvasTool(ctx, { format: "png", scope: { comment: cid } }));
    // region (90..140, 90..120) joined with the button it overlaps (100..220, 100..144), +16
    expect(meta(c).crop).toEqual({ x: 74, y: 74, w: 162, h: 86 });
    expect((meta(c).comment as { id: string }).id).toBe(cid);
    expect(id).toBeTruthy();
  });

  it("an empty selection returns the whole canvas with a note", async () => {
    const { ctx } = await open();
    const c = asContent(readCanvasTool(ctx, { format: "png", scope: "selection" }));
    const m = meta(c);
    expect(m.crop).toBeUndefined();
    expect(String(m.note)).toMatch(/nothing is selected/);
    expect(pngSize(bytes(c)).w).toBeGreaterThanOrEqual(390);
  });

  it("variant * is refused for images; wf and elements are unchanged", async () => {
    const { ctx } = await open();
    expect(() => readCanvasTool(ctx, { format: "png", variant: "*" })).toThrow(/wf/);
    expect(readCanvasTool(ctx, { format: "wf" })).not.toBeInstanceOf(McpContent);
  });

  it("over MCP: png comes back as an image block", async () => {
    const ctx = createContext({ port: 0 });
    cleanup.push(() => ctx.host.close());
    const server = createMcpServer(ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    cleanup.push(() => client.close());
    await client.callTool({ name: "open_canvas", arguments: {} });
    const res = (await client.callTool({ name: "read_canvas", arguments: { format: "png" } })) as { content: Array<{ type: string; data?: string; mimeType?: string }> };
    expect(res.content.map((c) => c.type)).toEqual(["image", "text"]);
    expect(res.content[0]!.mimeType).toBe("image/png");
    expect([...Buffer.from(res.content[0]!.data!, "base64").subarray(0, 8)]).toEqual(PNG_SIG);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("export");
  });
});

describe("renderExport", () => {
  it("returns wf, svg and png for one container and throws on an unknown one", async () => {
    const { ctx, screen, ydoc } = await open();
    addButton(ctx, screen);
    const wf = renderExport(ydoc, screen, "main", "wf");
    expect(wf).toMatchObject({ ext: "wf", mime: expect.stringContaining("text/plain") });
    expect(wf.data.toString("utf8")).toBe("phone\nstyle clean\nbtn 100 100 220 144 Go\n");
    const svg = renderExport(ydoc, screen, "main", "svg");
    expect(svg.data.toString("utf8")).toMatch(/^<svg\b/);
    expect(svg.mime).toBe("image/svg+xml");
    const png = renderExport(ydoc, screen, "main", "png");
    expect([...png.data.subarray(0, 8)]).toEqual(PNG_SIG);
    expect(pngSize(png.data)).toEqual({ w: png.width, h: png.height });
    expect(() => renderExport(ydoc, "nope", "main", "png")).toThrow(/unknown screen/);
    expect(() => renderExport(ydoc, screen, "nope", "svg")).toThrow(/unknown screen/);
  });
});

describe("export tool", () => {
  it("one screen into a directory, into a named file, and a part", async () => {
    const { ctx, screen } = await open();
    addButton(ctx, screen);
    const dir = tmp();
    const a = exportTool(ctx, { format: "svg", screen, path: join(dir, "out", "nested") });
    expect(a.paths).toHaveLength(1);
    expect(a.paths[0]!.startsWith(join(dir, "out", "nested"))).toBe(true);
    expect(a.paths[0]!.endsWith(".svg")).toBe(true);
    expect(readFileSync(a.paths[0]!, "utf8")).toMatch(/^<svg\b/);

    const file = join(dir, "x", "login.png");
    const b = exportTool(ctx, { format: "png", screen, path: file });
    expect(b.paths).toEqual([file]);
    expect([...readFileSync(file).subarray(0, 8)]).toEqual(PNG_SIG);

    // an existing file is replaced only with overwrite: true
    exportTool(ctx, { format: "wf", screen, path: join(dir, "t.wf") });
    expect(() => exportTool(ctx, { format: "wf", screen, path: join(dir, "t.wf") })).toThrow(/already exists/);
    exportTool(ctx, { format: "wf", screen, path: join(dir, "t.wf"), overwrite: true });
    expect(readFileSync(join(dir, "t.wf"), "utf8")).toContain("btn 100 100 220 144 Go");
  });

  it("refuses a path outside the cwd and <CW_HOME>/exports, a `..` escape, and symlinks", async () => {
    const { ctx, screen } = await open();
    const dir = tmp();
    const outside = mkdtempSync(join(tmpdir(), "cw-outside-"));
    cleanup.push(() => rmSync(outside, { recursive: true, force: true }));
    // outside both roots
    expect(() => exportTool(ctx, { format: "wf", screen, path: join(outside, "a.wf") })).toThrow(/outside/);
    // a `..` escape out of the allowed dir
    expect(() => exportTool(ctx, { format: "wf", screen, path: join(dir, "..", "..", "esc.wf") })).toThrow(/outside/);
    expect(existsSync(join(dir, "..", "..", "esc.wf"))).toBe(false);
    // a symlinked directory that leads out
    symlinkSync(outside, join(dir, "link"));
    expect(() => exportTool(ctx, { format: "wf", screen, path: join(dir, "link", "a.wf") })).toThrow(/symlink/);
    expect(existsSync(join(outside, "a.wf"))).toBe(false);
    // a symlinked target file, also with overwrite
    writeFileSync(join(outside, "victim.wf"), "keep");
    symlinkSync(join(outside, "victim.wf"), join(dir, "t.wf"));
    expect(() => exportTool(ctx, { format: "wf", screen, path: join(dir, "t.wf"), overwrite: true })).toThrow(/symlink/);
    expect(readFileSync(join(outside, "victim.wf"), "utf8")).toBe("keep");
  });

  it("without screen: every screen's main variant as <screen-slug>.<ext>", async () => {
    const { ctx } = await open();
    manageScreens(ctx, { action: "add", name: "Second Page", summary: "add" });
    const dir = tmp();
    const r = exportTool(ctx, { format: "wf", path: dir });
    expect(r.paths).toHaveLength(2);
    expect(r.paths.every((p) => p.startsWith(dir) && p.endsWith(".wf") && existsSync(p))).toBe(true);
    expect(r.paths.some((p) => p.endsWith("second-page.wf"))).toBe(true);
  });

  it("unknown screen errors and writes nothing", async () => {
    const { ctx } = await open();
    const dir = tmp();
    expect(() => exportTool(ctx, { format: "png", screen: "nope", path: dir })).toThrow(/unknown screen|nope/i);
    expect(existsSync(join(dir, "nope.png"))).toBe(false);
    expect(() => exportTool(ctx, { format: "png", variant: "main", path: dir })).toThrow(/screen/);
  });
});
