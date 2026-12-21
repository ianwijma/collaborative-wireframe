import { mkdirSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { art as board, chip, connect, fillPrompt, type Json } from "./helpers";

const SHOTS = "/tmp/cw-shots";

test("two browsers follow MCP edits and write_wf", async ({ browser }, testInfo) => {
  const { client, call } = await connect();
  const context = await browser.newContext(testInfo.project.use);
  try {
    const { url } = await call("open_canvas");
    const pages = [await context.newPage(), await context.newPage()];
    const errors: string[] = [];
    for (const [i, p] of pages.entries()) {
      p.on("pageerror", (e) => errors.push(String(e)));
      await p.goto(url);
      if (i === 0) await fillPrompt(p, "Ana"); // same context: the second page reuses the stored name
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
      // M2: the bottom toolbar sits under the canvas and ends at the viewport bottom
      const toolbar = (await p1.locator(".toolbar").boundingBox())!;
      expect(canvas.y + canvas.height).toBeCloseTo(toolbar.y, 0);
      expect(toolbar.y + toolbar.height).toBeCloseTo(vp.height, 0);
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
