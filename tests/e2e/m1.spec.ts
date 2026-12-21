import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test, type Page } from "@playwright/test";

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const SHOTS = "/tmp/cw-shots";

type Json = Record<string, any>;

async function connect(): Promise<{ client: Client; call: (name: string, args?: Json) => Promise<Json> }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, "mcp"],
    env: { ...getDefaultEnvironment(), CW_NO_OPEN: "1" },
    stderr: "inherit",
  });
  const client = new Client({ name: "cw-e2e", version: "0.0.0" });
  await client.connect(transport);
  const call = async (name: string, args: Json = {}): Promise<Json> => {
    const res = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    expect(res.isError ?? false, res.content[0]?.text).toBe(false);
    return JSON.parse(res.content[0]!.text) as Json;
  };
  return { client, call };
}

const board = (page: Page) => page.locator(".board svg");
const chip = (page: Page) => page.locator(".chip");

test("two browsers follow MCP edits and write_wf", async ({ browser }, testInfo) => {
  const { client, call } = await connect();
  const context = await browser.newContext(testInfo.project.use);
  try {
    const { url } = await call("open_canvas");
    const pages = [await context.newPage(), await context.newPage()];
    const errors: string[] = [];
    for (const p of pages) {
      p.on("pageerror", (e) => errors.push(String(e)));
      await p.goto(url);
    }
    for (const p of pages) {
      await expect(board(p)).toBeVisible();
      await expect(chip(p)).toHaveText(/synced/i);
    }

    // phone layout
    const [p1] = pages as [Page, Page];
    if (testInfo.project.name === "phone") {
      const vp = p1.viewportSize()!;
      const bar = (await p1.locator(".bar").boundingBox())!;
      const canvas = (await p1.locator(".canvas").boundingBox())!;
      expect(canvas.x).toBe(0);
      expect(canvas.width).toBe(vp.width);
      expect(canvas.y).toBeCloseTo(bar.y + bar.height, 0);
      expect(canvas.y + canvas.height).toBeCloseTo(vp.height, 0);
      const overflow = await p1.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    }
    const targets = p1.locator(".bar button, .bar a, .bar [role=button]");
    for (let i = 0; i < (await targets.count()); i++) {
      const b = (await targets.nth(i).boundingBox())!;
      expect(b.width).toBeGreaterThanOrEqual(44);
      expect(b.height).toBeGreaterThanOrEqual(44);
    }

    // edit_elements add
    const first = await call("read_canvas", { format: "elements" });
    expect(first.elements).toEqual([]);
    expect(first).not.toHaveProperty("text");
    const screen = first.screen as string;
    const edit = await call("edit_elements", {
      screen,
      base: first.base,
      summary: "add button",
      ops: [{ op: "add", type: "btn", x: 20, y: 300, w: 100, h: 44, props: { label: "Hello" } }],
    });
    expect(edit.rejected).toEqual([]);
    for (const p of pages) await expect(board(p)).toContainText("Hello");

    const afterEdit = await call("read_canvas", { format: "elements", screen });
    expect(afterEdit.elements).toHaveLength(1);
    expect(afterEdit).not.toHaveProperty("text");
    const helloId = afterEdit.elements[0].id as string;

    // write_wf: ids of matched elements are kept
    const wf = "phone\nstyle sketch\nstatus 0 0 390 44 9:41\nh 20 70 Welcome\nbtn 20 300 120 344 Hello\n";
    const w = await call("write_wf", { screen, base: afterEdit.base, summary: "draw screen", text: wf });
    expect(w.ok).toBe(true);
    expect(w.applied.added).toBe(2);
    for (const p of pages) {
      await expect(board(p)).toContainText("Welcome");
      await expect(board(p)).toContainText("Hello");
    }
    const read = await call("read_canvas", { format: "wf", screen });
    expect(read.text).toContain("Welcome");
    expect(read.text).toContain("Hello");
    expect(read.elements.map((e: Json) => e.type).sort()).toEqual(["btn", "h", "status"]);
    expect(read.elements.find((e: Json) => e.type === "btn").id).toBe(helloId);
    expect(read.diagnostics).toEqual([]);

    mkdirSync(SHOTS, { recursive: true });
    await p1.screenshot({ path: `${SHOTS}/${testInfo.project.name}.png` });

    // rejected write: overlap + outside
    const bad = await call("write_wf", {
      screen,
      base: read.base,
      summary: "bad",
      text: `${wf}btn 60 310 160 350 Overlap\nbtn 380 20 500 60 Outside\n`,
    });
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics.length).toBeGreaterThan(0);
    const still = await call("read_canvas", { format: "elements", screen });
    expect(still.elements).toHaveLength(3);
    expect(still.base).toBe(read.base);
    for (const p of pages) {
      await expect(board(p)).toContainText("Welcome");
      await expect(board(p)).not.toContainText("Overlap");
      await expect(board(p)).not.toContainText("Outside");
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await client.close();
  }
});
