import { z } from "zod";
import { canvasSize } from "../../catalog/docking.js";
import type { Diagnostic } from "../../iw/types.js";
import {
  exposeId,
  exposedDiagnostics,
  rectOf,
  requireDoc,
  resolveTarget,
  snapshot,
  touchLlm,
  type Rect,
  type Target,
  type ToolContext,
} from "../context.js";

export const readCanvasDescription =
  'Read one screen/variant. format "wf" (default) returns the generated .wf text plus the element list; "elements" returns only the list. Element ids are "<screen>/<variant>/<id>"; ids are not in the text (lines map to elements via `line`). `base` is the value to pass to the next edit. `diagnostics` are IW layout/syntax problems of the current content, each with the elementId on that line. scope "selection" reads the screen/variant the most recent human is looking at and lists only the elements they have selected (`text` stays the whole screen); use it for "this", "here", "that button".';

export const readCanvasShape = {
  format: z.enum(["wf", "elements"]).default("wf").describe('"wf" (default) or "elements" (no text)'),
  screen: z.string().optional().describe("Screen id or name. Default: the first screen."),
  variant: z.string().optional().describe("Variant id or name. Default: the screen's main variant."),
  scope: z
    .enum(["screen", "selection"])
    .default("screen")
    .describe('"screen" (default) or "selection": only the most recent human\'s selected elements; screen/variant then come from them'),
};

export interface CanvasElement {
  id: string;
  line: number;
  type: string;
  rect: Rect;
  props: Record<string, unknown>;
}

export interface ReadCanvasResult {
  screen: string;
  variant: string;
  base: number;
  size: { w: number; h: number };
  text?: string;
  elements: CanvasElement[];
  diagnostics: Array<Diagnostic & { elementId: string | null }>;
}

export function readCanvas(
  ctx: ToolContext,
  args: {
    format?: "wf" | "elements" | undefined;
    screen?: string | undefined;
    variant?: string | undefined;
    scope?: "screen" | "selection" | undefined;
  },
): ReadCanvasResult {
  const doc = requireDoc(ctx);
  let t: Target;
  let only: Set<string> | undefined;
  if (args.scope === "selection") {
    // the most recent human's screen/variant; `elements` is only what they have selected
    const human = doc.lastHuman();
    only = new Set(human?.state.selection ?? []);
    try {
      t = resolveTarget(doc, human?.state.screen, human?.state.variant);
    } catch {
      t = resolveTarget(doc, args.screen, args.variant);
      only = new Set();
    }
  } else t = resolveTarget(doc, args.screen, args.variant);
  touchLlm(t);
  const snap = snapshot(t);
  const lineOf = new Map(snap.generated.lines.map((l) => [l.elementId, l.line]));
  const result: ReadCanvasResult = {
    screen: t.screenId,
    variant: t.variantId,
    base: doc.seq,
    size: canvasSize(snap.canvas),
    elements: snap.elements
      .filter((el) => only === undefined || only.has(el.id))
      .map((el) => ({
        id: exposeId(t, el.id),
        line: lineOf.get(el.id) ?? 0,
        type: el.type,
        rect: rectOf(el, snap.canvas),
        props: el.props,
      })),
    diagnostics: exposedDiagnostics(t, snap),
  };
  if ((args.format ?? "wf") === "wf") result.text = snap.generated.text;
  return result;
}
