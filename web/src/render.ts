import { init, renderSvg } from "@ianwijma/instant-wireframe/loader";
import { useEffect, useMemo, useState } from "react";
import { generateWf } from "../../src/wf/generate";
import type { View } from "./model";

export type RenderState =
  | { kind: "empty" }
  | { kind: "error"; message: string }
  | { kind: "ok"; svg: string; width: number; height: number; diagnostics: string[] };

let iwReady: Promise<unknown> | undefined;
/** Loads the IW svg WASM from /iw (copied into the build, see vite.config.ts). */
export function loadIw(): Promise<unknown> {
  return (iwReady ??= init({ base: "/iw" }));
}

/** One line per IW warning or diagnostic (objects with a message are read defensively). */
function messages(list: readonly unknown[] | undefined): string[] {
  return (list ?? []).map((d) => {
    if (typeof d === "string") return d;
    const o = d as { message?: unknown; line?: unknown };
    const text = typeof o?.message === "string" ? o.message : JSON.stringify(d);
    return typeof o?.line === "number" && o.line > 0 ? `line ${o.line}: ${text}` : text;
  });
}

const CACHE_MAX = 80;
const cache = new Map<string, RenderState>();

/** `.wf` text as IW SVG, cached by (text, style, seed): board and variant views draw many small copies. */
export function renderWf(text: string, style: string | undefined, seed: number | undefined): RenderState {
  const key = `${style ?? ""}|${seed ?? ""}|${text}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let out: RenderState;
  try {
    const r = renderSvg(text, { style, seed });
    out = { kind: "ok", svg: r.svg, width: r.width, height: r.height, diagnostics: messages([...(r.diagnostics ?? []), ...(r.warnings ?? [])]) };
  } catch (e) {
    out = { kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, out);
  return out;
}

/** The `.wf` of a view with its part instances flattened (what IW draws and the drawer shows). */
export function viewWf(view: View) {
  return generateWf({ canvas: view.canvas, elements: view.elements, parts: view.partsMap });
}

/**
 * The view as IW SVG. The SVG is larger than the canvas (IW adds a margin on every side), so
 * `width`/`height` are the art size in canvas px; the canvas sits in its centre.
 */
export function renderView(view: View): RenderState {
  try {
    return renderWf(viewWf(view).text, view.canvas.style, view.seed);
  } catch (e) {
    return { kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
}

/** True once IW is loaded; an error message when it failed; undefined while loading. */
export function useIwReady(): true | string | undefined {
  const [ready, setReady] = useState<true | string>();
  useEffect(() => {
    let alive = true;
    loadIw().then(
      () => alive && setReady(true),
      (e: unknown) => alive && setReady(`IW failed to load: ${e}`),
    );
    return () => {
      alive = false;
    };
  }, []);
  return ready;
}

/** SVG for `view`; re-rendered whenever the view changes. `empty` until IW is loaded and a view exists. */
export function useRendered(view: View | undefined): RenderState {
  const ready = useIwReady();
  return useMemo<RenderState>(() => {
    if (typeof ready === "string") return { kind: "error", message: ready };
    if (!ready || !view) return { kind: "empty" };
    return renderView(view);
  }, [ready, view]);
}
