import type * as Y from "yjs";
import { canvasSize } from "../catalog/docking.js";
import { getVariant, getVariantCanvas } from "../model/doc.js";
import { generateFor } from "../wf/generate.js";
import { renderPng, renderSvg } from "./node.js";
import { cropPng, cropSvg, pngSize, type CropRect } from "./png-crop.js";

export type ExportFormat = "wf" | "svg" | "png";

/** Padding (canvas px) around a cropped region. */
export const CROP_PADDING = 16;
/** A crop whose longest side is below this is rendered at scale 2. */
const SMALL_CROP = 200;

export interface RenderOptions {
  /** crop to this rectangle (canvas px, before padding); padding is added and the result clamped to the canvas */
  crop?: CropRect;
  /** PNG scale; default 1, or 2 for a crop smaller than 200 px */
  scale?: number;
}

export interface Rendered {
  format: ExportFormat;
  ext: string;
  mime: string;
  /** file content: UTF-8 text for wf and svg, the PNG bytes for png */
  data: Buffer;
  /** size of `data` as an image (px; canvas size for wf) */
  width: number;
  height: number;
  /** the padded crop rect in canvas px, when cropped */
  crop?: CropRect;
  /** PNG scale used */
  scale?: number;
}

const META: Record<ExportFormat, { ext: string; mime: string }> = {
  wf: { ext: "wf", mime: "text/plain; charset=utf-8" },
  svg: { ext: "svg", mime: "image/svg+xml" },
  png: { ext: "png", mime: "image/png" },
};

export function extensionOf(format: ExportFormat): string {
  return META[format].ext;
}

/** Add padding to `r` and clamp it to a canvas of `w` x `h`. */
export function paddedCrop(r: CropRect, w: number, h: number, pad = CROP_PADDING): CropRect {
  const x1 = Math.max(0, Math.floor(r.x - pad));
  const y1 = Math.max(0, Math.floor(r.y - pad));
  const x2 = Math.min(w, Math.ceil(r.x + r.w + pad));
  const y2 = Math.min(h, Math.ceil(r.y + r.h + pad));
  return { x: x1, y: y1, w: Math.max(1, x2 - x1), h: Math.max(1, y2 - y1) };
}

/**
 * One screen/variant (or part container) of `doc` as `.wf` text, SVG or PNG, from the flattened `.wf`
 * (part instances inlined) with the canvas style and the doc's seed. The MCP `export` and `read_canvas`
 * tools and the HTTP export route use this. Throws on an unknown screen/variant.
 */
export function renderExport(doc: Y.Doc, screenId: string, variantId: string, format: ExportFormat, opts: RenderOptions = {}): Rendered {
  const container = getVariant(doc, screenId, variantId);
  if (!container) throw new Error(`unknown screen/variant ${screenId}/${variantId}`);
  const canvas = getVariantCanvas(container);
  const size = canvasSize(canvas);
  const wf = generateFor(doc, screenId, variantId).text;
  const meta = META[format];
  const base = { format, ext: meta.ext, mime: meta.mime } as const;
  if (format === "wf") return { ...base, data: Buffer.from(wf, "utf8"), width: size.w, height: size.h };

  const seedValue = doc.getMap("meta").get("seed");
  const seed = typeof seedValue === "number" ? seedValue : undefined;
  // the style is part of the .wf text (`style NAME`)
  const crop = opts.crop ? paddedCrop(opts.crop, size.w, size.h) : undefined;
  if (format === "svg") {
    const r = renderSvg(wf, undefined, seed);
    if (!crop) return { ...base, data: Buffer.from(r.svg, "utf8"), width: r.width, height: r.height };
    const margin = { x: (r.width - size.w) / 2, y: (r.height - size.h) / 2 };
    const c = cropSvg(r.svg, { x: crop.x + margin.x, y: crop.y + margin.y, w: crop.w, h: crop.h });
    return { ...base, data: Buffer.from(c.svg, "utf8"), width: c.w, height: c.h, crop };
  }

  const scale = opts.scale ?? (crop && Math.max(crop.w, crop.h) < SMALL_CROP ? 2 : 1);
  const png = renderPng(wf, undefined, scale, seed);
  if (!crop) {
    const s = pngSize(png);
    return { ...base, data: Buffer.from(png), width: s.w, height: s.h, scale };
  }
  const full = pngSize(png);
  const margin = { x: (full.w / scale - size.w) / 2, y: (full.h / scale - size.h) / 2 };
  const c = cropPng(png, {
    x: (crop.x + margin.x) * scale,
    y: (crop.y + margin.y) * scale,
    w: crop.w * scale,
    h: crop.h * scale,
  });
  return { ...base, data: Buffer.from(c.png), width: c.rect.w, height: c.rect.h, crop, scale };
}
