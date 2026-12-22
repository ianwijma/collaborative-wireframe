import type * as Y from "yjs";
import { z } from "zod";
import { canvasSize } from "../../catalog/docking.js";
import { commentExists } from "../../model/comments.js";
import { getVariantCanvas, getVariantElements } from "../../model/doc.js";
import { applyOps, OpError, type EditOp } from "../../model/ops.js";
import type { Element } from "../../model/types.js";
import {
  checkBase,
  exposeId,
  exposedDiagnostics,
  humanEditsSince,
  localId,
  originOf,
  requireDoc,
  resolveTarget,
  snapshot,
  touchLlm,
  withCall,
  type HumanEdit,
  type Target,
  type ToolContext,
} from "../context.js";

export type { EditOp };

export const editElementsDescription =
  'Small changes to one screen/variant (or one part: pass `part` instead of `screen`), in one transaction. ops: {op:"add", type, x, y, w?, h?, layer?, props?, above_id?} | {op:"update", id, set:{x?, y?, w?, h?, layer?, props?}} | {op:"delete", id} | {op:"reorder", id, above_id?}. props = {label?, flags?: [".d", ".red"], size?}. Ids are "<screen>/<variant>/<id>" as read_canvas returns them. Valid ops are applied, invalid ones come back in `rejected` with a reason. Point types (text, note, heading) get w/h from a text estimate. ' +
  'Place a shared part with {op:"add", type:"part", x, y, props:{partId}} (it takes the part\'s size; move it with update x/y/layer). Part elements shown on a screen (ids "<screen>/<variant>/<partId>:<id>") are read-only: change them with `part`. Pass the `base` of your last read_canvas. Call set_status(true) when you start a task and set_status(false) when you are done.';

const propsSchema = z.object({
  label: z.string().optional().describe('Text; "" clears it'),
  flags: z.array(z.string()).optional().describe('IW flags such as ".d", ".on", ".red", ".p70"; replaces the list'),
  size: z.number().nullable().optional().describe("Text size in px (whole number); null clears it"),
  partId: z.string().optional().describe('Only for type "part": id of the part to place'),
});

const addOp = z.object({
  op: z.literal("add"),
  type: z.string().describe("Element type or alias (list_element_types)"),
  x: z.number(),
  y: z.number(),
  w: z.number().optional(),
  h: z.number().optional(),
  layer: z.number().int().min(0).optional(),
  props: propsSchema.optional(),
  above_id: z.string().optional().describe("Paint directly above this element (same layer); default: on top"),
});
const updateOp = z.object({
  op: z.literal("update"),
  id: z.string(),
  set: z.object({
    x: z.number().optional(),
    y: z.number().optional(),
    w: z.number().optional(),
    h: z.number().optional(),
    layer: z.number().int().min(0).optional(),
    props: propsSchema.optional(),
  }),
});
const deleteOp = z.object({ op: z.literal("delete"), id: z.string() });
const reorderOp = z.object({ op: z.literal("reorder"), id: z.string(), above_id: z.string().optional() });

export const opSchema = z.discriminatedUnion("op", [addOp, updateOp, deleteOp, reorderOp]);

export const editElementsShape = {
  screen: z.string().optional().describe("Screen id or name (required unless `part` is given)"),
  variant: z.string().optional().describe("Variant id or name; default: main"),
  part: z.string().optional().describe("Part id or name: edit a shared part instead of a screen"),
  base: z.number().int().describe("`base` of your last read_canvas"),
  summary: z.string().describe("One line: what this change does"),
  comment_id: z.string().optional().describe("The comment this change answers (echoed in the result)"),
  ops: z.array(opSchema).min(1),
};

/** D11 / §6a rule 2: a human changed or deleted the element after `base`. */
class OpConflict extends OpError {
  constructor(
    message: string,
    readonly edit: HumanEdit,
  ) {
    super(message);
  }
}

/** Local id of a ref inside the target; a prefix of another screen/variant is an op error. */
function localRef(t: Target, ref: string): string {
  try {
    return localId(t, ref);
  } catch (e) {
    throw new OpError((e as Error).message);
  }
}

export interface EditResult {
  applied: Array<{ index: number; op: string; id: string }>;
  /** a conflict with a human edit also has `id`, `current` (null: deleted), `editedBy` (user id) and `seq` */
  rejected: Array<{
    index: number;
    op: string;
    reason: string;
    id?: string;
    current?: Element | null;
    editedBy?: string;
    seq?: number;
  }>;
  newIds: string[];
  /** seq after this edit; pass it as `base` next time */
  base: number;
  diagnostics: ReturnType<typeof exposedDiagnostics>;
  /** the `comment_id` of the call, when that comment exists */
  comment_id?: string;
}

/** D11: an op on an element a human changed after `base` is rejected; the other ops are applied. */
export function editElements(
  ctx: ToolContext,
  args: {
    screen?: string | undefined;
    variant?: string | undefined;
    part?: string | undefined;
    base: number;
    summary: string;
    comment_id?: string | undefined;
    ops: EditOp[];
  },
): EditResult {
  const doc = requireDoc(ctx);
  checkBase(doc, args.base);
  if (args.screen === undefined && args.part === undefined) throw new Error("pass `screen` (or `part`)");
  const t = resolveTarget(doc, args.screen, args.variant, args.part);
  const map = getVariantElements(t.variant);

  const res = withCall(ctx, doc, "llm_edit", args.summary, () =>
    applyOps(doc.ydoc, t.screenId, t.variantId, args.ops, originOf(ctx), {
      partSize: (partId) => {
        const part = doc.ydoc.getMap<Y.Map<unknown>>("parts").get(partId);
        return part ? canvasSize(getVariantCanvas(part)) : undefined;
      },
      resolveRef: (ref) => localRef(t, ref),
      guard: (id) => {
        const [edit] = humanEditsSince(t, [id], args.base);
        if (!edit) return;
        const what = edit.current === null ? "deleted" : "changed";
        throw new OpConflict(
          `${edit.id} was ${what} by a human after your last read (base ${args.base}); call read_canvas again and work from the current version`,
          edit,
        );
      },
    }),
  );

  const applied: EditResult["applied"] = [];
  const rejected: EditResult["rejected"] = [];
  for (const o of res.outcomes) {
    if (!o.error) {
      applied.push({ index: o.index, op: o.op, id: exposeId(t, o.id!) });
    } else if (o.error instanceof OpConflict) {
      const { id, current, editedBy, seq } = o.error.edit;
      rejected.push({ index: o.index, op: o.op, reason: o.error.message, id, current, editedBy, seq });
    } else rejected.push({ index: o.index, op: o.op, reason: o.error.message });
  }
  /** plain ids added or updated: the LLM's awareness selection */
  const touched = new Set([...res.addedIds, ...res.updatedIds]);
  touchLlm(t, [...touched].filter((id) => map.has(id)));

  return {
    applied,
    rejected,
    newIds: res.addedIds.map((id) => exposeId(t, id)),
    base: doc.baseSeq,
    diagnostics: applied.length > 0 ? exposedDiagnostics(t, snapshot(t)) : [],
    ...(args.comment_id !== undefined && commentExists(doc.ydoc, args.comment_id) ? { comment_id: args.comment_id } : {}),
  };
}
