import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CATALOG, estimateTextSize } from "../src/catalog/catalog.js";
import { canvasSize } from "../src/catalog/docking.js";
import { checkWf, renderPng, renderSvg } from "../src/iw/node.js";
import { applyWf } from "../src/wf/apply.js";
import { generateWf } from "../src/wf/generate.js";
import { ALL_FIXTURES, TYPE_FIXTURES, view, type Fixture } from "./fixtures/index.js";
import { SCREEN, VARIANT, docWith } from "./helpers/doc.js";
import { decodePng, diffBbox } from "./helpers/png.js";

/**
 * Drift guard (spec 2.3, D39). Runs on every IW pin change:
 *  1. every fixture: no diagnostics, SVG size = canvas + padding
 *  2. per-type line-up: PNG bounding box of one element alone vs the model rect
 *  3. round trip (model -> .wf -> parse -> match -> model)
 *  4. golden SVGs (refresh with UPDATE_GOLDEN=1, together with a pin change)
 */

const PINNED_IW_VERSION = "0.2.0";
const SEED = 1;
const PAD = 20; // 38 in the `spec` style, which is not used here
const DEBUG = process.env.CW_DRIFT_DEBUG === "1";
const here = dirname(fileURLToPath(import.meta.url));
const GOLDEN_DIR = join(here, "golden");

describe("pinned IW", () => {
  it(`is v${PINNED_IW_VERSION}`, () => {
    // package.json is not in the package's `exports`, so read it from the link.
    const pkgPath = join(here, "..", "node_modules", "@ianwijma", "instant-wireframe", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
    expect(pkg.version).toBe(PINNED_IW_VERSION);
  });
});

describe("drift 1: no diagnostics, size = canvas + padding", () => {
  for (const fx of ALL_FIXTURES) {
    it(fx.name, () => {
      const g = generateWf(fx);
      expect(checkWf(g.text).diagnostics).toEqual([]);
      const r = renderSvg(g.text, undefined, SEED);
      expect(r.diagnostics).toEqual([]);
      const { w, h } = canvasSize(fx.canvas);
      expect(r.width).toBe(w + 2 * PAD);
      expect(r.height).toBe(h + 2 * PAD);
    });
  }
});

// ---- drift 2: line-up ----

/**
 * How the PNG bounding box of a lone element relates to its model rect (left, top, right, bottom):
 *  e = equals the rect side within the style tolerance (stroke width, sketch wobble),
 *  i = IW paints less than the rect there (no outline, text or icons only, bar content), so the
 *      box must lie inside the rect (+ tolerance) but need not touch it.
 * Tolerance: 2 px in `clean`, 4 px in `sketch` (double stroke + wobble up to 1.6 px, measured <= 3).
 * Point types (t n h) have their own rule: x exact, y top 0..4 px below the line top, ink height
 * within the estimated line, width within 0.5..1.1 x the D44 estimate (the estimate may be too wide,
 * never too narrow).
 */
const TOL: Record<string, number> = { clean: 2, sketch: 4 };
const DEFAULT_SIDES = "eeee";
const SIDES: Record<string, string> = {
  p: "eiei", // grey lines only, inset from top and bottom
  chk: "eiii", // box + label, no outline of the rect
  radio: "eiii",
  tog: "eiei", // 22 px switch centred in the rect
  slider: "eiei", // track + handle
  list: "eiee", // rows start below the top edge
  side: "ieee", // border on the right only
  ico: "iiii", // glyph drawn at 92% of the box
  status: "iiii", // text and icons, no fill
  nav: "eiee", // bottom border only
  tabs: "eeei", // content ends above the bottom edge
  sheet: "eeei", // surface fill equals the background; outline runs past the bottom (clipped)
};

function sidesOk(sides: string, d: number[], tol: number): string[] {
  const names = ["left", "top", "right", "bottom"];
  const bad: string[] = [];
  d.forEach((v, k) => {
    const exact = sides[k] === "e";
    // d = box edge - rect edge; "inside" means the box edge is not beyond the rect edge
    const inside = k < 2 ? v >= -tol : v <= tol;
    if (exact ? Math.abs(v) > tol : !inside) bad.push(`${names[k]} ${v.toFixed(1)}`);
  });
  return bad;
}

interface Row {
  style: string;
  type: string;
  rect: [number, number, number, number];
  bbox: [number, number, number, number] | null;
  d: [number, number, number, number] | null;
}
const rows: Row[] = [];

for (const style of ["clean", "sketch"] as const) {
  describe(`drift 2: line-up, style ${style}`, () => {
    const blank = decodePng(renderPng(generateWf({ canvas: { preset: "phone", style }, elements: [] }).text, undefined, 1, SEED));
    // `blur` alone on a blank canvas changes nothing; it has its own test below.
    for (const base of TYPE_FIXTURES.filter((f) => f.elements[0]!.type !== "blur")) {
      const el = base.elements[0]!;
      it(el.type, () => {
        const fx: Fixture = { ...base, canvas: { ...base.canvas, style } };
        const png = decodePng(renderPng(generateWf(fx).text, undefined, 1, SEED));
        const bb = diffBbox(png, blank);
        const rect: [number, number, number, number] =
          el.w !== undefined && el.h !== undefined ? [el.x, el.y, el.x + el.w, el.y + el.h] : [el.x, el.y, el.x, el.y];
        const box: [number, number, number, number] | null = bb ? [bb.x1 - PAD, bb.y1 - PAD, bb.x2 - PAD, bb.y2 - PAD] : null;
        const d = box ? ([box[0] - rect[0], box[1] - rect[1], box[2] - rect[2], box[3] - rect[3]] as Row["d"]) : null;
        rows.push({ style, type: el.type, rect, bbox: box, d });
        expect(box, "element must paint something").not.toBeNull();
        const tol = TOL[style]!;
        const kind = CATALOG.find((c) => c.type === el.type)!.kind;
        if (kind === "point") {
          const est = estimateTextSize(el.type, el.props.label, el.props.size);
          expect(est).toEqual({ w: el.w, h: el.h });
          const [bx1, by1, bx2, by2] = box!;
          expect(Math.abs(bx1 - el.x), "x").toBeLessThanOrEqual(tol);
          expect(by1 - el.y, "top below line top").toBeGreaterThanOrEqual(0);
          expect(by1 - el.y, "top below line top").toBeLessThanOrEqual(4);
          expect(by2 - by1, "ink height").toBeLessThanOrEqual(est.h + 4);
          expect(by2 - by1, "ink height").toBeGreaterThanOrEqual(est.h * 0.5);
          expect(bx2 - bx1, "ink width vs D44 estimate").toBeLessThanOrEqual(est.w * 1.1);
          expect(bx2 - bx1, "ink width vs D44 estimate").toBeGreaterThanOrEqual(est.w * 0.5);
        } else {
          const bad = sidesOk(SIDES[el.type] ?? DEFAULT_SIDES, d!, tol);
          expect(bad, `${style} ${el.type}: rect ${rect.join(",")} bbox ${box!.join(",")}`).toEqual([]);
        }
      });
    }

    it("blur changes the pixels of what is painted before it", () => {
      const backdrop = "phone\nstyle " + style + "\nb 20 100 220 180 Label .f\n";
      const plain = decodePng(renderPng(backdrop, undefined, 1, SEED));
      const blurred = decodePng(renderPng(backdrop + "blur 6\n", undefined, 1, SEED));
      const bb = diffBbox(blurred, plain);
      expect(bb).not.toBeNull();
      expect(bb!.x1).toBeLessThanOrEqual(PAD + 20);
      expect(bb!.y1).toBeLessThanOrEqual(PAD + 100);
    });

    it("text anchors: .c centres on x, .r ends at x", () => {
      const png = (flag: string) =>
        decodePng(renderPng(`phone\nstyle ${style}\nt 200 100 Anchored text ${flag}\n`, undefined, 1, SEED));
      const bc = diffBbox(png(".c"), blank)!;
      expect(Math.abs((bc.x1 + bc.x2) / 2 - PAD - 200)).toBeLessThanOrEqual(TOL[style]! + 1);
      const br = diffBbox(png(".r"), blank)!;
      expect(Math.abs(br.x2 - PAD - 200)).toBeLessThanOrEqual(TOL[style]! + 1);
    });
  });
}

describe("drift 2: report", () => {
  it("prints the table when CW_DRIFT_DEBUG=1", () => {
    if (!DEBUG) return;
    for (const r of rows) {
      console.log(`${r.style.padEnd(7)} ${r.type.padEnd(7)} rect ${r.rect.join(",")}  bbox ${r.bbox?.join(",")}  d ${r.d?.join(",")}`);
    }
  });
});

// ---- drift 3: round trip ----

describe("drift 3: round trip", () => {
  for (const fx of ALL_FIXTURES) {
    it(fx.name, () => {
      const t = docWith(fx.canvas, fx.elements);
      const before = t.elements().map(view);
      const r = applyWf(t.doc, SCREEN, VARIANT, generateWf(fx).text, "drift");
      expect(r.ok).toBe(true);
      expect(t.elements().map(view)).toEqual(before);
    });
  }
});

// ---- drift 4: golden SVGs ----

describe("drift 4: golden SVGs", () => {
  const update = process.env.UPDATE_GOLDEN === "1";
  for (const fx of ALL_FIXTURES) {
    it(fx.name, () => {
      const svg = renderSvg(generateWf(fx).text, undefined, SEED).svg;
      const file = join(GOLDEN_DIR, `${fx.name}.svg`);
      if (update) {
        mkdirSync(GOLDEN_DIR, { recursive: true });
        writeFileSync(file, svg);
        return;
      }
      expect(existsSync(file), `missing golden ${file}; run UPDATE_GOLDEN=1 pnpm vitest run tests/drift.test.ts`).toBe(true);
      expect(svg).toBe(readFileSync(file, "utf8"));
    });
  }
});
