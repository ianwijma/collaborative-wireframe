import { getVariant, getVariantElements, parsePartContainer } from "../../model/doc.js";
import { listParts, listScreens } from "../../model/structure.js";
import { exposeId, requireDoc, touchLlm, type ToolContext } from "../context.js";
import { readThreads } from "../threads.js";

export const getContextDescription =
  'Who is on the canvas and what they look at: {doc, base, screens: [{id, name, main, elementCount, variants: [{id, name, main, recommended, elementCount}]}], parts: [{id, name, usedBy}], online: [{id, name, color, kind: "human"|"llm", screen, variant, part?, selection, dragging}], openComments, lastHuman}. `part` is set for a person who has a part open. Selections and `dragging` are element ids as read_canvas returns them. lastHuman is the person whose tab changed last (the one who means "this" or "here"); read_canvas with scope "selection" returns their selected elements.';

export const getContextShape = {};

export interface OnlineUser {
  id: string;
  name: string;
  color: string;
  kind: "human" | "llm";
  screen: string;
  variant: string;
  /** set when this user is in a part (`screen` is then `@part:<id>`) */
  part?: string;
  /** exposed ids */
  selection: string[];
  /** exposed id, or null */
  dragging: string | null;
}

export interface ContextScreen {
  id: string;
  name: string;
  /** id of the main variant */
  main: string;
  /** elements in the main variant */
  elementCount: number;
  variants: Array<{ id: string; name: string; main: boolean; recommended: boolean; elementCount: number }>;
}

export interface ContextPart {
  id: string;
  name: string;
  /** number of screen variants that use it */
  usedBy: number;
}

export interface ContextResult {
  doc: string;
  base: number;
  /** screens in order, with their variants */
  screens: ContextScreen[];
  parts: ContextPart[];
  online: OnlineUser[];
  openComments: number;
  lastHuman: { id: string; name: string } | null;
}

export function getContext(ctx: ToolContext): ContextResult {
  const doc = requireDoc(ctx);
  touchLlm({ doc });
  const count = (screenId: string, variantId: string): number => {
    const v = getVariant(doc.ydoc, screenId, variantId);
    return v ? getVariantElements(v).size : 0;
  };
  const screens = listScreens(doc.ydoc).map((s): ContextScreen => ({
    id: s.id,
    name: s.name,
    main: s.main,
    elementCount: count(s.id, s.main),
    variants: s.variants.map((v) => ({ id: v.id, name: v.name, main: v.id === s.main, recommended: v.recommended, elementCount: count(s.id, v.id) })),
  }));
  const parts = listParts(doc.ydoc).map((p): ContextPart => ({ id: p.id, name: p.name, usedBy: p.usedBy.length }));
  const online = doc.online().map(({ state }): OnlineUser => {
    const screen = state.screen ?? "";
    const variant = state.variant ?? "";
    const t = { screenId: screen, variantId: variant };
    const partId = parsePartContainer(screen);
    return {
      ...(partId !== undefined ? { part: partId } : {}),
      id: state.user.id,
      name: state.user.name,
      color: state.user.color,
      kind: state.user.kind,
      screen,
      variant,
      selection: (Array.isArray(state.selection) ? state.selection : []).map((id) => exposeId(t, id)),
      dragging: state.dragging ? exposeId(t, state.dragging) : null,
    };
  });
  const last = doc.lastHuman();
  return {
    doc: doc.name,
    base: doc.baseSeq,
    screens,
    parts,
    online,
    openComments: readThreads(doc).filter((c) => c.status !== "resolved").length,
    lastHuman: last ? { id: last.state.user.id, name: last.state.user.name } : null,
  };
}
