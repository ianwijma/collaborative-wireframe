import { init, renderSvg } from "@ianwijma/instant-wireframe/loader";
import { useEffect, useMemo, useState } from "react";
import { generateWf } from "../../src/wf/generate";
import type { View } from "./model";

export type RenderState =
  | { kind: "empty" }
  | { kind: "error"; message: string }
  | { kind: "ok"; svg: string; width: number; height: number };

let iwReady: Promise<unknown> | undefined;
/** Loads the IW svg WASM from /iw (copied into the build, see vite.config.ts). */
export function loadIw(): Promise<unknown> {
  return (iwReady ??= init({ base: "/iw" }));
}

/**
 * The view as IW SVG. The SVG is larger than the canvas (IW adds a margin on every side), so
 * `width`/`height` are the art size in canvas px; the canvas sits in its centre.
 */
export function renderView(view: View): RenderState {
  try {
    const { text } = generateWf({ canvas: view.canvas, elements: view.elements });
    const r = renderSvg(text, { style: view.canvas.style, seed: view.seed });
    return { kind: "ok", svg: r.svg, width: r.width, height: r.height };
  } catch (e) {
    return { kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
}

/** SVG for `view`; re-rendered whenever the view changes. `empty` until IW is loaded and a view exists. */
export function useRendered(view: View | undefined): RenderState {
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
  return useMemo<RenderState>(() => {
    if (typeof ready === "string") return { kind: "error", message: ready };
    if (!ready || !view) return { kind: "empty" };
    return renderView(view);
  }, [ready, view]);
}
