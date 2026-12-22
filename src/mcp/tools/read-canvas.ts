import type * as Y from "yjs";
import { z } from "zod";
import { canvasSize } from "../../catalog/docking.js";
import { idsInRegion } from "../../model/comments.js";
import { sortedVariantIds } from "../../model/doc.js";
import { threadById, type ThreadOut } from "../threads.js";
import type { Diagnostic } from "../../iw/types.js";
import { renderExport } from "../../iw/export.js";
import { imageBlock, McpContent } from "../content.js";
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
  'Read one screen/variant (or a part). format "wf" (default) returns the generated .wf text plus the element list; "elements" returns only the list. Element ids are "<screen>/<variant>/<id>"; ids are not in the text (lines map to elements via `line`). `base` is the value to pass to the next edit. `diagnostics` are IW layout/syntax problems of the current content, each with the elementId on that line. scope "selection" reads the screen/variant the most recent human is looking at and lists only the elements they have selected (`text` stays the whole screen); use it for "this", "here", "that button". scope {comment: id} reads the comment\'s screen/variant, lists the elements in its marked area plus the ones it was anchored to, and returns the thread as `comment`. ' +
  'part: id or name of a shared part to read it instead of a screen (excludes screen/variant). A screen that uses parts has `instances: [{id, partId, rect}]` and the part\'s elements inlined in `elements` with readOnly:true and ids "<screen>/<variant>/<partId>:<id>"; change those through the part. variant "*" returns {variants: [...]}: every variant of the screen, to compare them. ' +
  'format "png" returns an image of the screen as it looks (use it to check the look; wf is cheaper for structure) plus {screen, variant, base, size, crop?}; format "svg" returns the SVG text. With scope "selection" or {comment} the image is cropped to the selected/marked area plus 16 px (an empty selection returns the whole canvas with a note). png and svg do not support variant "*".';

export const readCanvasShape = {
  format: z
    .enum(["wf", "elements", "png", "svg"])
    .default("wf")
    .describe('"wf" (default), "elements" (no text), "png" (an image of the screen) or "svg" (SVG text)'),
  screen: z.string().optional().describe("Screen id or name. Default: the first screen."),
  variant: z
    .string()
    .optional()
    .describe('Variant id or name. Default: the screen\'s main variant. "*": every variant of the screen ({variants: [...]}).'),
  part: z.string().optional().describe("Part id or name: read a shared part instead of a screen."),
  scope: z
    .union([z.enum(["screen", "selection"]), z.object({ comment: z.string().describe("`id` of a comment") })])
    .default("screen")
    .describe(
      '"screen" (default), "selection" (only the most recent human\'s selected elements; screen/variant then come from them) or {comment: id} (the comment\'s screen/variant: only the elements in its marked area plus the ones it was anchored to, and the thread as `comment`)',
    ),
};

export interface CanvasElement {
  id: string;
  line: number;
  type: string;
  rect: Rect;
  props: Record<string, unknown>;
  /** an element of a part inlined on a screen: change it through the part */
  readOnly?: true;
  /** inlined element: the part instance (exposed id) it belongs to; the same part can be placed twice, so `id` alone is not unique */
  instanceId?: string;
}

export interface PartInstanceOut {
  id: string;
  partId: string;
  rect: Rect;
}

export interface ReadCanvasResult {
  screen: string;
  variant: string;
  /** set when a part was read */
  part?: string;
  base: number;
  size: { w: number; h: number };
  text?: string;
  elements: CanvasElement[];
  /** part instances on this screen/variant (only when there are any) */
  instances?: PartInstanceOut[];
  /** e.g. an instance of a part that no longer exists */
  warnings?: string[];
  diagnostics: Array<Diagnostic & { elementId: string | null }>;
  /** scope {comment}: the thread */
  comment?: ThreadOut;
}

export interface ReadAllVariantsResult {
  screen: string;
  base: number;
  variants: ReadCanvasResult[];
}

type Args = {
  format?: "wf" | "elements" | "png" | "svg" | undefined;
  screen?: string | undefined;
  variant?: string | undefined;
  part?: string | undefined;
  scope?: "screen" | "selection" | { comment: string } | undefined;
};

function describe(t: Target, format: "wf" | "elements", only?: Set<string>, comment?: ThreadOut): ReadCanvasResult {
  const doc = t.doc;
  touchLlm(t);
  const snap = snapshot(t);
  let want = only;
  if (comment) {
    const bare = new Set(comment.elementIds.map((id) => id.split("/").pop()!));
    want = new Set([...idsInRegion(snap.elements, snap.canvas, comment.region), ...snap.elements.filter((e) => bare.has(e.id)).map((e) => e.id)]);
  }
  // keyed by (instance, id): a part placed twice inlines the same ids twice
  const lineOf = new Map(snap.generated.lines.map((l) => [`${l.instanceId ?? ""}|${l.elementId}`, l.line]));
  const own = snap.elements
    .filter((el) => el.type !== "part" && (want === undefined || want.has(el.id)))
    .map((el): CanvasElement => ({
      id: exposeId(t, el.id),
      line: lineOf.get(`|${el.id}`) ?? 0,
      type: el.type,
      rect: rectOf(el, snap.canvas),
      props: el.props,
    }));
  // inlined ones are never selected or anchored: they only show up in a plain read
  const inlined =
    want !== undefined
      ? []
      : snap.inlined.map((i): CanvasElement => ({
          id: exposeId(t, i.id),
          line: lineOf.get(`${i.instanceId}|${i.id}`) ?? 0,
          type: i.element.type,
          rect: rectOf(i.element, snap.canvas),
          props: i.element.props,
          readOnly: true,
          instanceId: exposeId(t, i.instanceId),
        }));
  const result: ReadCanvasResult = {
    screen: t.screenId,
    variant: t.variantId,
    base: doc.baseSeq,
    size: canvasSize(snap.canvas),
    elements: [...own, ...inlined].sort((a, b) => a.line - b.line),
    diagnostics: exposedDiagnostics(t, snap),
  };
  if (t.partId !== undefined) result.part = t.partId;
  const instances = snap.instances.filter((e) => want === undefined || want.has(e.id));
  if (instances.length > 0) {
    result.instances = instances.map((e) => ({ id: exposeId(t, e.id), partId: String(e.props.partId ?? ""), rect: rectOf(e, snap.canvas) }));
  }
  if (snap.missingParts.length > 0) {
    result.warnings = snap.missingParts.map(
      (e) => `${exposeId(t, e.id)} is an instance of part "${String(e.props.partId ?? "")}", which no longer exists; it writes nothing (delete the instance)`,
    );
  }
  if (comment) result.comment = comment;
  if (format === "wf") result.text = snap.generated.text;
  return result;
}

export function readCanvas(ctx: ToolContext, args: Args): ReadCanvasResult {
  const doc = requireDoc(ctx);
  let t: Target;
  let only: Set<string> | undefined;
  let comment: ThreadOut | undefined;
  if (typeof args.scope === "object") {
    comment = threadById(doc, args.scope.comment);
    t = resolveTarget(doc, comment.screen, comment.variant);
  } else if (args.scope === "selection") {
    // the most recent human's screen/variant; `elements` is only what they have selected
    const human = doc.lastHuman();
    only = new Set(human?.state.selection ?? []);
    try {
      t = resolveTarget(doc, human?.state.screen, human?.state.variant);
    } catch {
      t = resolveTarget(doc, args.screen, args.variant, args.part);
      only = new Set();
    }
  } else t = resolveTarget(doc, args.screen, args.variant, args.part);
  return describe(t, args.format === "elements" ? "elements" : "wf", only, comment);
}

export interface RenderedCanvasInfo {
  screen: string;
  variant: string;
  part?: string;
  base: number;
  /** pixel size of the image */
  size: { w: number; h: number };
  /** the cropped area in canvas px (padding included); absent for the whole canvas */
  crop?: Rect;
  note?: string;
  diagnostics?: ReadCanvasResult["diagnostics"];
  comment?: ThreadOut;
}

/** Bounding box of rects. */
function union(rects: Rect[]): Rect {
  const x1 = Math.min(...rects.map((r) => r.x));
  const y1 = Math.min(...rects.map((r) => r.y));
  const x2 = Math.max(...rects.map((r) => r.x + r.w));
  const y2 = Math.max(...rects.map((r) => r.y + r.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** `read_canvas` with format png or svg (D9): the flattened .wf rendered by IW; scopes selection and {comment} are cropped. */
export function readCanvasImage(ctx: ToolContext, args: Args & { format: "png" | "svg" }): McpContent {
  if (args.variant === "*") throw new Error('variant "*" supports the formats "wf" and "elements" only');
  const info = readCanvas(ctx, { ...args, format: "elements" });
  const doc = requireDoc(ctx);
  let note: string | undefined;
  let crop: Rect | undefined;
  if (typeof args.scope === "object" || args.scope === "selection") {
    const rects = info.elements.map((e) => e.rect);
    if (info.comment) rects.push(info.comment.region);
    if (rects.length > 0) crop = union(rects);
    else note = args.scope === "selection" ? "nothing is selected: the whole canvas is shown" : "the comment marks no area: the whole canvas is shown";
  }
  const r = renderExport(doc.ydoc, info.screen, info.variant, args.format, crop ? { crop } : {});
  const meta: RenderedCanvasInfo = { screen: info.screen, variant: info.variant, base: info.base, size: { w: r.width, h: r.height } };
  if (info.part !== undefined) meta.part = info.part;
  if (r.crop) meta.crop = r.crop;
  if (note) meta.note = note;
  if (info.diagnostics.length > 0) meta.diagnostics = info.diagnostics;
  if (info.comment) meta.comment = info.comment;
  if (args.format === "png") return new McpContent([imageBlock(r.data), { type: "text", text: JSON.stringify(meta) }]);
  return new McpContent([{ type: "text", text: JSON.stringify({ ...meta, svg: r.data.toString("utf8") }) }]);
}

/** variant "*": one entry per variant of the screen, main first, then by creation (for compare). */
export function readAllVariants(ctx: ToolContext, args: Args): ReadAllVariantsResult {
  const doc = requireDoc(ctx);
  if (args.part !== undefined) throw new Error('a part has no variants; variant "*" is for screens');
  const first = resolveTarget(doc, args.screen);
  const screen = doc.ydoc.getMap<Y.Map<unknown>>("screens").get(first.screenId)!;
  const ids = sortedVariantIds(screen);
  const main = first.variantId;
  const ordered = [main, ...ids.filter((id) => id !== main)];
  return {
    screen: first.screenId,
    base: doc.baseSeq,
    variants: ordered.map((v) => describe(resolveTarget(doc, first.screenId, v), args.format === "elements" ? "elements" : "wf")),
  };
}

/** The `read_canvas` tool: `variant: "*"` reads every variant, anything else one; png and svg render it. */
export function readCanvasTool(ctx: ToolContext, args: Args): ReadCanvasResult | ReadAllVariantsResult | McpContent {
  if (args.format === "png" || args.format === "svg") return readCanvasImage(ctx, { ...args, format: args.format });
  return args.variant === "*" ? readAllVariants(ctx, args) : readCanvas(ctx, args);
}
