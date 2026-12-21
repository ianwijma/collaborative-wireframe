import { describe, expect, it } from "vitest";
import { applyWf, diagnosticsWithElementIds, validateWf } from "../src/wf/apply.js";
import { generateWf } from "../src/wf/generate.js";
import { SCREEN_SHARE, fixture } from "./fixtures/index.js";
import { SCREEN, VARIANT, docWith } from "./helpers/doc.js";

const GOOD = "phone\nstyle clean\nbtn 20 20 120 60 Go\nt 20 80 Hello\n";

describe("validateWf (D53)", () => {
  it("accepts clean text", () => {
    const v = validateWf(GOOD);
    expect(v.ok).toBe(true);
    expect(v.diagnostics).toEqual([]);
    expect(v.formatted).toBe("");
  });

  it("rejects an IW warning (unknown flag, unknown style)", () => {
    const flag = validateWf("phone\nt 20 20 Photo .jpg\n");
    expect(flag.ok).toBe(false);
    expect(flag.diagnostics[0]).toMatchObject({ line: 2, kind: "warning" });
    expect(validateWf("phone\nstyle nope\n").ok).toBe(false);
  });

  it("rejects IW layout findings (overlap, outside)", () => {
    const overlap = validateWf("phone\nbtn 20 20 120 60 A\nbtn 60 30 160 70 B\n");
    expect(overlap.diagnostics.map((d) => d.kind)).toContain("overlap");
    const outside = validateWf("phone\nbtn 300 20 500 60 A\n");
    expect(outside.diagnostics.map((d) => d.kind)).toContain("outside");
    expect(outside.ok).toBe(false);
  });

  it("reports an unknown statement once", () => {
    const v = validateWf("phone\nbogus 1 2 3\nbtn 20 20 120 60 A\n");
    expect(v.ok).toBe(false);
    expect(v.diagnostics.filter((d) => d.line === 2)).toHaveLength(1);
    expect(v.formatted.match(/bogus 1 2 3/g)).toHaveLength(1);
  });

  it("rejects use, g and z with our own diagnostics in the IW shape", () => {
    for (const stmt of ["use parts/header.wf", "g 39 84.4", "z 1"]) {
      const v = validateWf(`phone\n${stmt}\nbtn 20 20 120 60 A\n`);
      expect(v.ok).toBe(false);
      const ours = v.diagnostics.find((d) => d.kind === "unsupported")!;
      expect(ours).toBeDefined();
      expect(Object.keys(ours).sort()).toEqual(
        ["column", "end_column", "file", "help", "kind", "label", "line", "message", "severity", "source_line"].sort(),
      );
      expect(ours).toMatchObject({ severity: "error", line: 2, source_line: stmt });
      expect(v.formatted).toContain("error:");
      expect(v.formatted).toContain(`--> <input>:2:1`);
      expect(v.formatted).toContain(`2 | ${stmt}`);
      expect(v.formatted).toContain("^^^");
    }
  });
});

describe("applyWf", () => {
  const start = fixture("a", { preset: "phone", style: "clean" }, [
    ["btn", [20, 20, 120, 60], "Go"],
    ["t", [20, 80], "Hello"],
  ]);

  it("text without a canvas line uses the variant's canvas, not phone", () => {
    const d = fixture("d", { preset: "desktop", style: "clean" }, [["t", [20, 20], "Hi"]]);
    const t = docWith(d.canvas, d.elements);
    const r = applyWf(t.doc, SCREEN, VARIANT, "nav\nb 1000 100 1200 200 Far\n", "llm:1");
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(t.canvas()).toMatchObject({ preset: "desktop", style: "clean" });
    const nav = t.elements().find((e) => e.type === "nav")!;
    expect(nav.w).toBe(1440);
    expect(t.elements().find((e) => e.type === "b")).toMatchObject({ x: 1000, w: 200 });
  });

  it("validates with the stored style when the text has a canvas line but no style line", () => {
    const t = docWith({ preset: "phone", style: "sketch" }, []);
    const r = applyWf(t.doc, SCREEN, VARIANT, "phone\nbtn 20 20 120 60 WWWWWWWWWWWWWWWWWWWW", "llm:1");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.diagnostics.some((d) => d.kind === "text-overflow")).toBe(true);
    expect(r.diagnostics.every((d) => d.line <= 2)).toBe(true);
    expect(t.elements()).toEqual([]);
  });

  it("reports diagnostic lines of the given text when the canvas line was added", () => {
    const t = docWith(start.canvas, start.elements);
    const r = applyWf(t.doc, SCREEN, VARIANT, "btn 20 20 120 60 Go\nuse x.wf\n", "llm:1");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.diagnostics.map((d) => d.line)).toContain(2);
    expect(r.formatted).toContain("use x.wf");
  });

  it("rejects all-or-nothing: nothing changes on any diagnostic", () => {
    const t = docWith(start.canvas, start.elements);
    const before = JSON.stringify(t.elements());
    const r = applyWf(t.doc, SCREEN, VARIANT, "phone\nbtn 20 20 120 60 Go\nuse x.wf\nt 20 80 Hello .jpg\n", "llm:1");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.diagnostics.length).toBeGreaterThanOrEqual(2);
    expect(r.formatted).toContain("error:");
    expect(JSON.stringify(t.elements())).toBe(before);
  });

  it("keeps ids of matched elements, adds new ones, deletes the rest, in one transaction", () => {
    const t = docWith(start.canvas, start.elements);
    const origins: unknown[] = [];
    let transactions = 0;
    t.doc.on("afterTransaction", (tr: { origin: unknown }) => {
      transactions++;
      origins.push(tr.origin);
    });
    const text = "phone\nstyle clean\nbtn 20 20 120 60 Go\nchip 20 100 90 128 New\n";
    const r = applyWf(t.doc, SCREEN, VARIANT, text, "llm:abc");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.deleted).toEqual(["e00002"]);
    expect(r.newIds).toHaveLength(1);
    expect(r.newIds[0]).toMatch(/^[a-z0-9]{6}$/);
    expect(r.applied).toEqual({ updated: [], added: 1, deleted: 1 });
    expect(transactions).toBe(1);
    expect(origins).toEqual(["llm:abc"]);
    const els = t.elements();
    expect(els.map((e) => e.id)).toEqual(["e00001", r.newIds[0]]);
    expect(els[1]).toMatchObject({ type: "chip", x: 20, y: 100, w: 70, h: 28, createdBy: "llm:abc", props: { label: "New", flags: [] } });
  });

  it("updates moved and relabelled elements in place", () => {
    const t = docWith(start.canvas, start.elements);
    const r = applyWf(t.doc, SCREEN, VARIANT, "phone\nstyle clean\nbtn 30 20 130 60 Go .s\nt 20 80 Hello there .b .20\n", "u");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.newIds).toEqual([]);
    expect(r.applied.updated.sort()).toEqual(["e00001", "e00002"]);
    const [btn, txt] = t.elements();
    expect(btn).toMatchObject({ id: "e00001", x: 30, props: { label: "Go", flags: [".s"] } });
    expect(txt).toMatchObject({ id: "e00002", y: 80, props: { label: "Hello there", flags: [".b"], size: 20 } });
    expect(txt!.w).toBeCloseTo("Hello there".length * 0.6 * 20, 5);
  });

  it("writes the text order into the paint order and keeps keys that already fit", () => {
    const t = docWith(start.canvas, start.elements);
    const orders0 = t.elements().map((e) => e.order);
    const r = applyWf(t.doc, SCREEN, VARIANT, "phone\nstyle clean\nt 20 80 Hello\nbtn 20 20 120 60 Go\n", "u");
    expect(r.ok).toBe(true);
    const els = t.elements();
    expect(els.map((e) => e.id)).toEqual(["e00002", "e00001"]);
    // one of the two keeps its key
    expect(els.filter((e) => orders0.includes(e.order))).toHaveLength(1);
  });

  it("applies the canvas size, and the style only when the text has one", () => {
    const t = docWith({ preset: "phone", style: "sketch" }, []);
    expect(applyWf(t.doc, SCREEN, VARIANT, "400x300\nb 10 10 50 50\n", "u").ok).toBe(true);
    expect(t.canvas()).toEqual({ w: 400, h: 300, style: "sketch" });
    expect(applyWf(t.doc, SCREEN, VARIANT, "tablet\nstyle dark\n", "u").ok).toBe(true);
    expect(t.canvas()).toEqual({ preset: "tablet", style: "dark" });
  });

  it("resolves docked statements without coordinates to a stored rect", () => {
    const t = docWith({ preset: "phone" }, []);
    const r = applyWf(t.doc, SCREEN, VARIANT, "phone\nstatus\nnav Title | Back\n", "u");
    expect(r.ok).toBe(true);
    expect(t.elements().map((e) => [e.type, e.y, e.h])).toEqual([
      ["status", 0, 44],
      ["nav", 44, 52],
    ]);
  });

  it("throws on an unknown screen or variant", () => {
    const t = docWith({ preset: "phone" }, []);
    expect(() => applyWf(t.doc, "nope", VARIANT, "phone\n", "u")).toThrow(/unknown screen/);
  });
});

describe("diagnosticsWithElementIds (D55)", () => {
  it("maps IW diagnostics to element ids by line", () => {
    const fx = fixture("d", { preset: "phone" }, [
      ["btn", [20, 20, 120, 60], "A"],
      ["btn", [60, 30, 160, 70], "B"],
    ]);
    const g = generateWf(fx);
    const ds = diagnosticsWithElementIds(g.text, g.lines);
    expect(ds.length).toBeGreaterThan(0);
    expect(ds.every((d) => d.elementId === "e00001" || d.elementId === "e00002")).toBe(true);
    expect(ds[0]!.kind).toBe("overlap");
  });

  it("is empty for a clean screen and null for lines without an element", () => {
    const g = generateWf(SCREEN_SHARE);
    expect(diagnosticsWithElementIds(g.text, g.lines)).toEqual([]);
    const ds = diagnosticsWithElementIds("phone\nstyle nope\n", []);
    expect(ds[0]!.elementId).toBeNull();
  });
});
