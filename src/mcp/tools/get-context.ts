import { readComments } from "../../model/comments.js";
import { exposeId, requireDoc, touchLlm, type ToolContext } from "../context.js";

export const getContextDescription =
  'Who is on the canvas and what they look at: {doc, base, online: [{id, name, color, kind: "human"|"llm", screen, variant, selection, dragging}], openComments, lastHuman}. Selections and `dragging` are element ids as read_canvas returns them. lastHuman is the person whose tab changed last (the one who means "this" or "here"); read_canvas with scope "selection" returns their selected elements.';

export const getContextShape = {};

export interface OnlineUser {
  id: string;
  name: string;
  color: string;
  kind: "human" | "llm";
  screen: string;
  variant: string;
  /** exposed ids */
  selection: string[];
  /** exposed id, or null */
  dragging: string | null;
}

export interface ContextResult {
  doc: string;
  base: number;
  online: OnlineUser[];
  openComments: number;
  lastHuman: { id: string; name: string } | null;
}

export function getContext(ctx: ToolContext): ContextResult {
  const doc = requireDoc(ctx);
  touchLlm({ doc });
  const online = doc.online().map(({ state }): OnlineUser => {
    const screen = state.screen ?? "";
    const variant = state.variant ?? "";
    const t = { screenId: screen, variantId: variant };
    return {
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
    base: doc.seq,
    online,
    openComments: readComments(doc.ydoc).filter((c) => c.status !== "resolved").length,
    lastHuman: last ? { id: last.state.user.id, name: last.state.user.name } : null,
  };
}
