import { z } from "zod";
import { canvasSize } from "../../catalog/docking.js";
import { addPartInstance, createPart, deletePart, listParts, renamePart } from "../../model/structure.js";
import {
  checkBase,
  exposeId,
  originOf,
  rejectIfHumanEdited,
  requireDoc,
  resolvePartId,
  resolveTarget,
  touchLlm,
  withCall,
  type ToolContext,
} from "../context.js";

export const managePartsDescription =
  'Shared parts: a group of elements (a header, a tab bar) drawn once and placed on many screens. action "create": new part (name, w?, h?; default 390x96); fill it with edit_elements/write_wf using `part`. "rename": part, name. "delete": removes the part and every instance of it on every screen; needs the `base` of your last read_canvas and is rejected when a human changed an element of the part or one of its instances after it. "place": adds an instance of the part to a screen/variant at x, y (default 0, 0; screen/variant default: first screen, main) and returns its id; its elements appear on the screen as read-only. Parts are ids or names. Returns {ok, action, part, parts, base} (place also {instance}, delete also {removed_instances}).';

export const managePartsShape = {
  action: z.enum(["create", "rename", "delete", "place"]),
  part: z.string().optional().describe("Part id or name (rename, delete, place)"),
  name: z.string().min(1).optional().describe("Name (create, rename)"),
  w: z.number().positive().optional().describe("create: part width in px"),
  h: z.number().positive().optional().describe("create: part height in px"),
  screen: z.string().optional().describe("place: screen id or name; default: the first screen"),
  variant: z.string().optional().describe("place: variant id or name; default: main"),
  x: z.number().optional().describe("place: x of the instance, default 0"),
  y: z.number().optional().describe("place: y of the instance, default 0"),
  base: z.number().int().optional().describe("`base` of your last read_canvas; required for delete"),
  summary: z.string().describe("One line: what this change does"),
};

export interface ManagePartsResult {
  ok: true;
  action: string;
  part: string;
  /** place: the instance, as an exposed id */
  instance?: string;
  /** delete: how many instances went with it */
  removed_instances?: number;
  parts: Array<{ id: string; name: string; size: { w: number; h: number }; usedBy: number }>;
  base: number;
}

function need<T>(value: T | undefined, what: string, action: string): T {
  if (value === undefined) throw new Error(`${action} needs \`${what}\``);
  return value;
}

/** One call = one timeline entry with the `summary` (copies and deletes get their bulk kind from the host). */
export function manageParts(ctx: ToolContext, args: Parameters<typeof managePartsBody>[1]): ManagePartsResult {
  return withCall(ctx, requireDoc(ctx), null, args.summary, () => managePartsBody(ctx, args));
}

function managePartsBody(
  ctx: ToolContext,
  args: {
    action: "create" | "rename" | "delete" | "place";
    part?: string | undefined;
    name?: string | undefined;
    w?: number | undefined;
    h?: number | undefined;
    screen?: string | undefined;
    variant?: string | undefined;
    x?: number | undefined;
    y?: number | undefined;
    base?: number | undefined;
    summary: string;
  },
): ManagePartsResult {
  const doc = requireDoc(ctx);
  const origin = originOf(ctx);
  const ydoc = doc.ydoc;
  let part: string;
  let instance: string | undefined;
  let removed: number | undefined;
  switch (args.action) {
    case "create": {
      const canvas = { w: args.w ?? 390, h: args.h ?? 96 };
      part = createPart(ydoc, { name: need(args.name, "name", "create"), canvas }, origin);
      break;
    }
    case "rename": {
      part = resolvePartId(doc, need(args.part, "part", "rename"));
      renamePart(ydoc, part, need(args.name, "name", "rename"), origin);
      break;
    }
    case "delete": {
      part = resolvePartId(doc, need(args.part, "part", "delete"));
      const base = need(args.base, "base", "delete");
      checkBase(doc, base);
      rejectIfHumanEdited(doc, base, { prefixes: [`@part:${part}/`], partIds: [part] });
      removed = listParts(ydoc)
        .find((p) => p.id === part)!
        .usedBy.reduce((n, u) => n + u.instanceIds.length, 0);
      deletePart(ydoc, part, origin);
      break;
    }
    case "place": {
      part = resolvePartId(doc, need(args.part, "part", "place"));
      const t = resolveTarget(doc, args.screen, args.variant);
      const id = addPartInstance(ydoc, t.screenId, t.variantId, part, { ...(args.x !== undefined ? { x: args.x } : {}), ...(args.y !== undefined ? { y: args.y } : {}) }, origin);
      instance = exposeId(t, id);
      touchLlm(t, [id]);
      break;
    }
  }
  touchLlm({ doc });
  return {
    ok: true,
    action: args.action,
    part,
    ...(instance !== undefined ? { instance } : {}),
    ...(removed !== undefined ? { removed_instances: removed } : {}),
    parts: listParts(ydoc).map((p) => ({ id: p.id, name: p.name, size: canvasSize(p.canvas), usedBy: p.usedBy.length })),
    base: doc.baseSeq,
  };
}
