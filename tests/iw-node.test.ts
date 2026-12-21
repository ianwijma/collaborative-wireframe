import { describe, expect, it } from "vitest";
import { checkWf, renderPng, renderSvg } from "../src/iw/node.js";

describe("iw node", () => {
  it("check reports a diagnostic on a bad line", () => {
    const r = checkWf("phone\nbtn 10 10 100 50 Ok\nbogus 1 2 3\n");
    expect(r.diagnostics.length).toBeGreaterThan(0);
    expect(r.diagnostics.some((d) => d.line === 3)).toBe(true);
    expect(r.formatted.length).toBeGreaterThan(0);
  });

  it("check is clean on a good source", () => {
    expect(checkWf("phone\nbtn 20 20 120 60 Ok\n").diagnostics).toEqual([]);
  });

  it("render_svg size = canvas + 2*20 pad for phone", () => {
    const r = renderSvg("phone\n", "clean", 1);
    // phone canvas is 390x844 (+ 20 pad each side)
    expect(r.width).toBe(390 + 40);
    expect(r.height).toBe(844 + 40);
    expect(r.svg).toContain("<svg");
    expect(r.diagnostics).toEqual([]);
  });

  it("render_png returns a PNG with the right dimensions", () => {
    const png = renderPng("phone\nbtn 20 20 120 60 Ok\n", "clean", 1, 1);
    expect(png.length).toBeGreaterThan(100);
    expect([...png.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(view.getUint32(16)).toBe(430);
    expect(view.getUint32(20)).toBe(884);
  });
});
