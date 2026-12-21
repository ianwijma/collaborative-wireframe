import { describe, expect, it } from "vitest";
import { parseWf } from "../src/wf/parse.js";
import { decodeLabel } from "../src/wf/label.js";
import { defaultSpot } from "../src/catalog/docking.js";

const one = (text: string) => parseWf(text).elements[0]!;

describe("parseWf canvas", () => {
  it("reads presets, WxH and s W H; the last size wins", () => {
    expect(parseWf("tablet").canvas).toEqual({ preset: "tablet" });
    expect(parseWf("400X300").canvas).toEqual({ w: 400, h: 300 });
    expect(parseWf("desktop\ns 400 260").canvas).toEqual({ w: 400, h: 260 });
    expect(parseWf("400x300\nwatch").canvas).toEqual({ preset: "watch" });
  });
  it("defaults to phone and reads style", () => {
    const p = parseWf("style dark\nb 1 2 3 4");
    expect(p.canvas).toEqual({ preset: "phone", style: "dark" });
    expect(p.canvasDeclared).toBe(false);
    expect(p.styleDeclared).toBe(true);
  });
});

describe("parseWf elements", () => {
  it("resolves aliases to canonical names", () => {
    const names = ["box", "button", "img", "avatar", "text", "toggle", "line", "check", "arrow", "para", "note", "input"];
    const types = names.map((n) => (["text", "note"].includes(n) ? one(`${n} 1 2 x`) : one(`${n} 1 2 3 4`)).type);
    expect(types).toEqual(["b", "btn", "i", "av", "t", "tog", "l", "chk", "a", "p", "n", "in"]);
    expect(one("BTN 1 2 30 40 Go").type).toBe("btn");
  });

  it("reads box corners, normalises them, but keeps l and a direction", () => {
    expect(one("b 100 50 0 0")).toMatchObject({ x: 0, y: 0, w: 100, h: 50 });
    expect(one("l 100 50 0 0")).toMatchObject({ x: 100, y: 50, w: -100, h: -50 });
    expect(one("a 0 0 10 -5")).toMatchObject({ x: 0, y: 0, w: 10, h: -5 });
  });

  it("reads points with the D44 width estimate and comma separators", () => {
    const t = one("t 10, 20 Hello");
    expect(t).toMatchObject({ type: "t", x: 10, y: 20, props: { label: "Hello", flags: [] } });
    expect(t.w).toBeCloseTo(5 * 0.6 * 15, 5);
    expect(t.h).toBeGreaterThan(0);
  });

  it("numbers after the coordinates are label text", () => {
    expect(one("btn 0 0 100 40 5 stars").props.label).toBe("5 stars");
    expect(one("t 10 20 30 Hi").props.label).toBe("30 Hi");
    expect(one("t 10 20 5").props.label).toBe("5");
  });

  it("skips box and point statements without all their numbers", () => {
    expect(parseWf("b 1 2 3\nt 5\nbtn Go").elements).toEqual([]);
  });

  it("handles quotes, escapes, comments and ;", () => {
    const p = parseWf('t 1 1 "a; b # c"\nt 1 2 a\\; b\\# c\nt 1 3 Hi # note\nt 1 4 Issue #42 and #fff\nt 1 5 x ; t 2 6 y');
    expect(p.elements.map((e) => e.props.label)).toEqual(["a; b # c", "a; b# c", "Hi", "Issue #42 and #fff", "x", "y"]);
    expect(p.elements.map((e) => e.line)).toEqual([1, 2, 3, 4, 5, 5]);
  });

  it("strips one outer quote pair and keeps one space each side", () => {
    expect(one('t 1 1 "  hi  "').props.label).toBe(" hi ");
    expect(one('t 1 1 "hi"').props.label).toBe("hi");
    expect(one('t 1 1 \\"hi\\"').props.label).toBe('"hi"');
  });

  it("unescapes flag-shaped words", () => {
    expect(one("t 1 1 Visit example \\.com").props.label).toBe("Visit example .com");
    expect(decodeLabel("Save \\.5")).toBe("Save .5");
  });

  it("keeps flags verbatim; .zN is the layer, a bare .N is the size", () => {
    const e = one("btn 0 0 100 40 Go .s .red .r8 .z3 .14");
    expect(e.props).toEqual({ label: "Go", flags: [".s", ".red", ".r8"], size: 14 });
    expect(e.layer).toBe(3);
    expect(one("list 0 0 100 100 .n3 .x").props).toEqual({ flags: [".n3", ".x"] });
    expect(one("slider 0 0 100 20 .p30").props.flags).toEqual([".p30"]);
  });

  it("leftmost duplicate of layer and size wins", () => {
    const e = one("t 1 1 A .z1 .z2 .10 .20");
    expect(e.layer).toBe(1);
    expect(e.props.size).toBe(10);
  });

  it("an unknown flag-shaped word stays in the label", () => {
    expect(one("t 1 1 Photo .jpg").props).toEqual({ label: "Photo .jpg", flags: [] });
    expect(one("t 1 1 Save .5 now").props.label).toBe("Save .5 now");
  });

  it("dim and blur take the whole canvas", () => {
    const e = one("390x500\ndim 40");
    expect(e).toMatchObject({ type: "dim", x: 0, y: 0, w: 390, h: 500, props: { label: "40", flags: [] } });
    expect(parseWf("phone\nblur .z2").elements[0]).toMatchObject({ type: "blur", layer: 2, w: 390, h: 844 });
  });
});

describe("parseWf docking defaults (wf-language 5.3)", () => {
  it("docks bars without coordinates in paint order", () => {
    const p = parseWf("phone\nstatus\nnav Title\ntabs A | B\nkbd\ntoast Saved");
    const r = (i: number) => [p.elements[i]!.x, p.elements[i]!.y, p.elements[i]!.w, p.elements[i]!.h];
    expect(r(0)).toEqual([0, 0, 390, 44]);
    expect(r(1)).toEqual([0, 44, 390, 52]);
    expect(r(2)).toEqual([0, 772, 390, 72]);
    expect(r(3)).toEqual([0, 512, 390, 260]);
    // toast is 44 high, y1 = bot - 60 with bot = 512
    expect(r(4)).toEqual([35, 452, 320, 44]);
  });

  it("overlays: sheet, modal", () => {
    const p = parseWf("phone\nsheet Share\nmodal A | B");
    expect(p.elements[0]).toMatchObject({ x: 0, y: 464.2, w: 390, h: 379.8 });
    expect(p.elements[1]).toMatchObject({ x: 25, y: 327, w: 340, h: 190 });
  });

  it("layer decides the slot, and explicit coordinates never move the cursors", () => {
    const p = parseWf("phone\nnav First .z1\nnav Second\nstatus 0 0 390 20\nstatus");
    // paint order: Second (z0), status without coordinates (z0), First (z1)
    expect(p.elements[1]!.y).toBe(0);
    expect(p.elements[3]!.y).toBe(52);
    expect(p.elements[0]!.y).toBe(96);
    expect(p.elements[2]).toMatchObject({ y: 0, h: 20 });
  });

  it("a dockable command with 1-3 numbers docks and the numbers are label text", () => {
    const e = one("nav 2024 Report");
    expect(e).toMatchObject({ x: 0, y: 0, w: 390, h: 52, props: { label: "2024 Report" } });
  });

  it("matches defaultSpot for the same canvas and placed bars", () => {
    const p = parseWf("phone\nstatus\nnav\ntabs\ntoast");
    const placed = p.elements.slice(0, 3);
    expect(defaultSpot("toast", { preset: "phone" }, placed)).toMatchObject({
      x: p.elements[3]!.x,
      y: p.elements[3]!.y,
      w: p.elements[3]!.w,
      h: p.elements[3]!.h,
    });
    expect(defaultSpot("btn", { preset: "phone" })).toBeUndefined();
  });
});

describe("parseWf unsupported statements", () => {
  const text = "phone\nuse parts/header.wf\ng 39 84.4\nz 1\nmenu 1 2 3 4 A | B\nfrobnicate 1 2\nb 1 2 3 4";

  it("reports use, g, z, menu and unknown commands as errors of kind unsupported", () => {
    const p = parseWf(text);
    expect(p.diagnostics.map((d) => d.line)).toEqual([2, 3, 4, 5, 6]);
    for (const d of p.diagnostics) {
      expect(d.kind).toBe("unsupported");
      expect(d.severity).toBe("error");
      expect(d.file).toBe("<input>");
      expect(d.column).toBe(1);
      expect(d.end_column).toBeGreaterThan(d.column);
      expect(d.source_line).toBe(text.split("\n")[d.line - 1]);
      expect(d.message.length).toBeGreaterThan(0);
      expect(d.label.length).toBeGreaterThan(0);
    }
    expect(p.diagnostics[0]!.message).toContain("`use`");
    expect(p.diagnostics[2]!.help).toContain(".z");
    expect(p.diagnostics[4]!.message).toContain("frobnicate");
    // the supported statement is still parsed
    expect(p.elements.map((e) => e.type)).toEqual(["b"]);
  });

  it("reports the column of a statement after ;", () => {
    const p = parseWf("b 1 2 3 4;  use x.wf");
    expect(p.diagnostics[0]).toMatchObject({ line: 1, column: 13 });
  });
});
