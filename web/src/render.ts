import { init, renderSvg } from "@ianwijma/instant-wireframe/loader";
import { useEffect, useState } from "react";
import type * as Y from "yjs";
import { getVariant, getVariantCanvas, getVariantElements, listElements } from "../../src/model/doc";
import { generateWf } from "../../src/wf/generate";

export interface Rendered {
  screenName: string;
  svg: string;
  width: number;
  height: number;
}

export type RenderState =
  | { kind: "empty" }
  | { kind: "error"; message: string }
  | ({ kind: "ok" } & Rendered);

let iwReady: Promise<unknown> | undefined;
/** Loads the IW svg WASM from /iw (copied into the build, see vite.config.ts). */
export function loadIw(): Promise<unknown> {
  return (iwReady ??= init({ base: "/iw" }));
}

/** First screen (lowest `order`) and its main variant, rendered to SVG. */
export function renderFirstScreen(doc: Y.Doc): RenderState {
  const screens = doc.getMap<Y.Map<unknown>>("screens");
  const first = [...screens.entries()].sort(([ai, a], [bi, b]) => {
    const ao = String(a.get("order") ?? "");
    const bo = String(b.get("order") ?? "");
    return ao < bo ? -1 : ao > bo ? 1 : ai < bi ? -1 : ai > bi ? 1 : 0;
  })[0];
  if (!first) return { kind: "empty" };
  const [screenId, screen] = first;
  const variant = getVariant(doc, screenId);
  if (!variant?.get("canvas") || !variant.get("elements")) return { kind: "empty" };

  try {
    const canvas = getVariantCanvas(variant);
    const elements = listElements(getVariantElements(variant));
    const seed = doc.getMap("meta").get("seed");
    const { text } = generateWf({ canvas, elements });
    const r = renderSvg(text, {
      style: canvas.style,
      seed: typeof seed === "number" ? seed : undefined,
    });
    return {
      kind: "ok",
      screenName: String(screen.get("name") ?? ""),
      svg: r.svg,
      width: r.width,
      height: r.height,
    };
  } catch (e) {
    return { kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
}

/** Re-renders (at most once per frame) on every change of the doc. */
export function useRendered(doc: Y.Doc | undefined): RenderState {
  const [state, setState] = useState<RenderState>({ kind: "empty" });

  useEffect(() => {
    if (!doc) return;
    let alive = true;
    let frame = 0;
    const run = () => {
      frame = 0;
      if (alive) setState(renderFirstScreen(doc));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(run);
    };
    loadIw().then(
      () => {
        if (!alive) return;
        run();
        doc.on("update", schedule);
      },
      (e: unknown) => alive && setState({ kind: "error", message: `IW failed to load: ${e}` }),
    );
    return () => {
      alive = false;
      if (frame) cancelAnimationFrame(frame);
      doc.off("update", schedule);
    };
  }, [doc]);

  return state;
}
