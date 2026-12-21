import * as Y from "yjs";
import { canvasSize } from "../catalog/docking.js";
import { getEntry, textBounds } from "../catalog/catalog.js";
import type { DocHost, HostedDoc } from "../server/host.js";
import { getVariantCanvas, getVariantElements, listElements } from "../model/doc.js";
import type { Canvas, Element } from "../model/types.js";
import { generateWf, type GeneratedWf } from "../wf/generate.js";
import { diagnosticsWithElementIds, type DiagnosticWithElement } from "../wf/apply.js";

export interface ToolContext {
  host: DocHost;
  /** id of this `cw mcp` process; the origin of its edits is `llm:<session>` */
  session: string;
  /** doc of the last open_canvas */
  activeDoc?: string;
}

export function originOf(ctx: ToolContext): string {
  return `llm:${ctx.session}`;
}

export function requireDoc(ctx: ToolContext): HostedDoc {
  const doc = ctx.activeDoc ? ctx.host.get(ctx.activeDoc) : undefined;
  if (!doc) throw new Error("no canvas is open: call open_canvas first");
  return doc;
}

export interface Target {
  doc: HostedDoc;
  screenId: string;
  variantId: string;
  variant: Y.Map<unknown>;
}

/**
 * The element id inside `t` for a ref: a bare id, or an exposed id `<screen>/<variant>/<id>` whose
 * screen and variant must be those of `t` (an id never resolves in another screen/variant).
 * Throws an Error with a message for the LLM.
 */
export function localId(t: Pick<Target, "screenId" | "variantId">, ref: string): string {
  if (!ref.includes("/")) return ref;
  const parts = ref.split("/");
  const [screen, variant, id] = parts;
  if (parts.length !== 3 || !id) throw new Error(`bad element id "${ref}": expected "<screen>/<variant>/<id>"`);
  if (screen !== t.screenId || variant !== t.variantId) {
    throw new Error(`element id "${ref}" belongs to ${screen}/${variant}, not ${t.screenId}/${t.variantId}`);
  }
  return id;
}

/** Thrown when an LLM write touches elements a human changed after its `base` (D11). */
export class HumanEditedError extends Error {
  constructor(readonly ids: string[]) {
    super(
      `${ids.length === 1 ? "element was" : "elements were"} changed by a human after your last read: ${ids.join(", ")}. Nothing was applied. Call read_canvas again and work from the current version.`,
    );
  }
}

/** Ids (exposed form) among `ids` that a human changed after `base`. */
export function humanEditedSince(t: Target, ids: Iterable<string>, base: number): string[] {
  const out: string[] = [];
  for (const id of ids) if (t.doc.lastHumanSeq(t.screenId, t.variantId, id) > base) out.push(exposeId(t, id));
  return out;
}

export function exposeId(t: Pick<Target, "screenId" | "variantId">, id: string): string {
  return `${t.screenId}/${t.variantId}/${id}`;
}

/**
 * Screen and variant of a tool call. `screen` is a screen id, a screen name, or an exposed id prefix
 * (`<screen>` or `<screen>/<variant>`). Without `screen`: the first screen by `order`. Without
 * `variant`: the screen's main variant. Throws an Error with a message for the LLM.
 */
export function resolveTarget(doc: HostedDoc, screen?: string, variant?: string): Target {
  const screens = doc.ydoc.getMap<Y.Map<unknown>>("screens");
  let screenRef = screen;
  let variantRef = variant;
  if (screenRef !== undefined && screenRef.includes("/")) {
    const [s, v] = screenRef.split("/");
    screenRef = s;
    variantRef ??= v || undefined;
  }
  let screenId: string | undefined;
  if (screenRef === undefined || screenRef === "") {
    const sorted = [...screens.entries()].sort((a, b) => String(a[1].get("order")).localeCompare(String(b[1].get("order"))));
    screenId = sorted[0]?.[0];
  } else if (screens.has(screenRef)) {
    screenId = screenRef;
  } else {
    const want = screenRef.toLowerCase();
    screenId = [...screens.entries()].find(([, s]) => String(s.get("name")).toLowerCase() === want)?.[0];
  }
  const screenMap = screenId ? screens.get(screenId) : undefined;
  if (!screenId || !screenMap) {
    const known = [...screens.entries()].map(([id, s]) => `${id} (${String(s.get("name"))})`).join(", ");
    throw new Error(`unknown screen "${screen ?? ""}"; known: ${known || "none"}`);
  }
  const variants = screenMap.get("variants") as Y.Map<Y.Map<unknown>>;
  let variantId: string | undefined;
  if (variantRef === undefined || variantRef === "") variantId = screenMap.get("main") as string | undefined;
  else if (variants.has(variantRef)) variantId = variantRef;
  else {
    const want = variantRef.toLowerCase();
    variantId = [...variants.entries()].find(([, v]) => String(v.get("name")).toLowerCase() === want)?.[0];
  }
  const variantMap = variantId ? variants.get(variantId) : undefined;
  if (!variantId || !variantMap) {
    const known = [...variants.keys()].join(", ");
    throw new Error(`unknown variant "${variantRef ?? ""}" on screen ${screenId}; known: ${known}`);
  }
  return { doc, screenId, variantId, variant: variantMap };
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Bounding rect of an element in canvas px (lines and arrows may store a negative w/h). */
export function rectOf(el: Element, canvas: Canvas): Rect {
  const kind = getEntry(el.type)?.kind;
  if (kind === "point") return textBounds(el);
  if (kind === "full") {
    const s = canvasSize(canvas);
    return { x: 0, y: 0, w: el.w ?? s.w, h: el.h ?? s.h };
  }
  const w = el.w ?? getEntry(el.type)?.defaultSize?.w ?? 0;
  const h = el.h ?? getEntry(el.type)?.defaultSize?.h ?? 0;
  return { x: Math.min(el.x, el.x + w), y: Math.min(el.y, el.y + h), w: Math.abs(w), h: Math.abs(h) };
}

export interface Snapshot {
  canvas: Canvas;
  elements: Element[];
  generated: GeneratedWf;
}

export function snapshot(t: Target): Snapshot {
  const canvas = getVariantCanvas(t.variant);
  const elements = listElements(getVariantElements(t.variant));
  return { canvas, elements, generated: generateWf({ canvas, elements }) };
}

/** D55: IW diagnostics of the generated text, with the exposed id of the element on each line. */
export function exposedDiagnostics(t: Target, snap: Snapshot): DiagnosticWithElement[] {
  return diagnosticsWithElementIds(snap.generated.text, snap.generated.lines).map((d) => ({
    ...d,
    elementId: d.elementId === null ? null : exposeId(t, d.elementId),
  }));
}
