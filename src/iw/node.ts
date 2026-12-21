import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import * as svgMod from "@ianwijma/instant-wireframe/svg";
import * as pngMod from "@ianwijma/instant-wireframe/png";
import type { CheckResult, Diagnostic, SvgResult } from "./types.js";

const PKG = "@ianwijma/instant-wireframe";
const FONT_FILES = [
  "LiberationSans-Regular.ttf",
  "LiberationSans-Bold.ttf",
  "ShareTechMono-Regular.ttf",
  "PatrickHand-Regular.ttf",
  "IndieFlower-Regular.ttf",
  "Kalam-Regular.ttf",
  "PermanentMarker-Regular.ttf",
];

function wasmBytes(spec: string): Uint8Array {
  const jsPath = fileURLToPath(import.meta.resolve(spec));
  return readFileSync(join(dirname(jsPath), "wf_wasm_bg.wasm"));
}

function fontBytes(name: string): Uint8Array {
  return readFileSync(fileURLToPath(import.meta.resolve(`${PKG}/fonts/${name}`)));
}

svgMod.initSync({ module: wasmBytes(`${PKG}/svg`) });

type ResvgLike = {
  Resvg: new (svg: string, opts?: object) => { render(): { asPng(): Uint8Array } };
};
let pngReady = false;
try {
  pngMod.initSync({ module: wasmBytes(`${PKG}/png`) });
  for (const f of FONT_FILES) {
    try {
      pngMod.register_font(fontBytes(f));
    } catch (e) {
      process.stderr.write(`cw: font ${f} not registered: ${String(e)}\n`);
    }
  }
  pngReady = true;
} catch (e) {
  process.stderr.write(`cw: png wasm initSync failed, falling back to resvg-js: ${String(e)}\n`);
}

export function checkWf(src: string): CheckResult {
  const r = svgMod.check(src) as { diagnostics?: Diagnostic[]; formatted?: string };
  return { diagnostics: r.diagnostics ?? [], formatted: r.formatted ?? "" };
}

export function renderSvg(src: string, style?: string, seed?: number): SvgResult {
  const r = svgMod.render_svg(src, style ?? null, seed ?? null) as {
    svg: string;
    width: number;
    height: number;
    diagnostics?: Diagnostic[];
  };
  return { svg: r.svg, width: r.width, height: r.height, diagnostics: r.diagnostics ?? [] };
}

export function renderPng(src: string, style?: string, scale?: number, seed?: number): Uint8Array {
  if (pngReady) return pngMod.render_png(src, style ?? null, scale ?? null, seed ?? null);
  return renderPngFallback(src, style, scale, seed);
}

function renderPngFallback(src: string, style?: string, scale?: number, seed?: number): Uint8Array {
  // Only reached when png initSync failed. @resvg/resvg-js must then be installed.
  const { svg } = renderSvg(src, style, seed);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Resvg } = createRequire(import.meta.url)("@resvg/resvg-js") as ResvgLike;
  const opts = scale && scale !== 1 ? { fitTo: { mode: "zoom", value: scale } } : undefined;
  return new Resvg(svg, opts).render().asPng();
}
