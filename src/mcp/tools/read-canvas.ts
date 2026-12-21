import { z } from "zod";
import { canvasSize } from "../../catalog/docking.js";
import type { Diagnostic } from "../../iw/types.js";
import { exposeId, exposedDiagnostics, rectOf, requireDoc, resolveTarget, snapshot, type Rect, type ToolContext } from "../context.js";

export const readCanvasDescription =
  'Read one screen/variant. format "wf" (default) returns the generated .wf text plus the element list; "elements" returns only the list. Element ids are "<screen>/<variant>/<id>"; ids are not in the text (lines map to elements via `line`). `base` is the value to pass to the next edit. `diagnostics` are IW layout/syntax problems of the current content, each with the elementId on that line.';

export const readCanvasShape = {
  format: z.enum(["wf", "elements"]).default("wf").describe('"wf" (default) or "elements" (no text)'),
  screen: z.string().optional().describe("Screen id or name. Default: the first screen."),
  variant: z.string().optional().describe("Variant id or name. Default: the screen's main variant."),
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
  args: { format?: "wf" | "elements" | undefined; screen?: string | undefined; variant?: string | undefined },
): ReadCanvasResult {
  const doc = requireDoc(ctx);
  const t = resolveTarget(doc, args.screen, args.variant);
  const snap = snapshot(t);
  const lineOf = new Map(snap.generated.lines.map((l) => [l.elementId, l.line]));
  const result: ReadCanvasResult = {
    screen: t.screenId,
    variant: t.variantId,
    base: doc.seq,
    size: canvasSize(snap.canvas),
    elements: snap.elements.map((el) => ({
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
