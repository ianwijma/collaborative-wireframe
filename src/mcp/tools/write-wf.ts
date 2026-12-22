import { z } from "zod";
import type { Diagnostic } from "../../iw/types.js";
import { commentExists } from "../../model/comments.js";
import { applyWf } from "../../wf/apply.js";
import { matchElements, matchStageOne } from "../../wf/match.js";
import { PART_TYPE } from "../../catalog/catalog.js";
import { PART_VARIANT, getVariantElements, listElements, partContainerId } from "../../model/doc.js";
import type * as Y from "yjs";
import {
  HumanEditedError,
  checkBase,
  exposeId,
  humanEditsIn,
  humanEditsSince,
  originOf,
  requireDoc,
  resolveTarget,
  touchLlm,
  withCall,
  type HumanEdit,
  type Target,
  type ToolContext,
} from "../context.js";

export const writeWfDescription =
  "Big changes: send the full .wf of one screen/variant (or of one part: pass `part` instead of `screen`). Element ids are kept by matching (same type + label + position), new elements get new ids, the rest is deleted. A screen that uses parts has their lines in its text: keep all lines of a part exactly as read_canvas shows them (the instance stays; move them all by the same offset to move it) or remove all of them (the instance is deleted); a part with only some of its lines is rejected. Change a part itself with `part`. All or nothing: any IW diagnostic (syntax, overlap, outside, text-overflow, hidden) or unsupported statement (use, g, z) rejects the write; fix the text and send it again. Returns {ok:true, applied:{updated, added, deleted}, newIds, deleted, base, diagnostics:[]} or {ok:false, diagnostics, formatted}. Call set_status(true) when you start a task and set_status(false) when you are done.";

export const writeWfShape = {
  screen: z.string().optional().describe("Screen id or name (required unless `part` is given)"),
  variant: z.string().optional().describe("Variant id or name; default: main"),
  part: z.string().optional().describe("Part id or name: write a shared part instead of a screen"),
  base: z.number().int().describe("`base` of your last read_canvas"),
  summary: z.string().describe("One line: what this change does"),
  text: z.string().describe("The complete .wf text"),
  comment_id: z.string().optional().describe("The comment this change answers (echoed in the result)"),
};

export type WriteWfResult =
  | {
      ok: false;
      base: number;
      diagnostics: Diagnostic[];
      formatted: string;
      /** exposed ids a human changed after `base` */
      humanEdited?: string[];
      /** the same elements with their current version (null: deleted), the editor's user id and seq */
      rejected?: Array<Pick<HumanEdit, "id" | "current" | "editedBy" | "seq" | "kind">>;
    }
  | {
      ok: true;
      applied: { updated: string[]; added: number; deleted: number };
      newIds: string[];
      deleted: string[];
      base: number;
      diagnostics: Diagnostic[];
      /** the `comment_id` of the call, when that comment exists */
      comment_id?: string;
    };

type WfGuard = NonNullable<Parameters<typeof applyWf>[5]>;

/** D11: the `applyWf` guard that throws a HumanEditedError for an element a human changed or deleted after `base`. */
export function humanGuard(t: Target, base: number): WfGuard {
  return (touched, added, touchedParts = []) => {
    // human deletes are memory-only: after a restart a stale line of an element deleted before it cannot be told from a new one
    if (added.length > 0 && t.doc.baseBeforeLoad(base)) {
      throw new Error(
        `base ${base} is from before the server restarted and cannot be checked for human deletes. Nothing was applied. Call read_canvas again and work from the current version.`,
      );
    }
    const edited = humanEditsSince(t, touched, base);
    // deleting or moving a part instance (or losing lines of it) from a text older than a human edit inside the part
    for (const e of humanEditsIn(t.doc, base, { prefixes: touchedParts.map((p) => `@part:${p}/@part/`) })) {
      if (!edited.some((x) => x.id === e.id)) edited.push(e);
    }
    // a stale line the human deleted after `base` would come back as an add: reject it too
    const gone = t.doc.humanDeletedSince(t.screenId, t.variantId, base);
    const goneParts = gone.filter((g) => g.element.type === PART_TYPE);
    const goneOthers = gone.filter((g) => g.element.type !== PART_TYPE);
    if (goneOthers.length > 0 && added.length > 0) {
      const hits = matchElements(
        goneOthers.map((g) => g.element),
        added,
      );
      for (const [id] of hits.matched) {
        const g = goneOthers.find((x) => x.element.id === id)!;
        edited.push({ id: exposeId(t, id), current: null, editedBy: g.edit.author, seq: g.edit.seq, kind: "delete" });
      }
    }
    // an instance a human deleted: its inlined lines in the stale text would come back as plain elements
    for (const g of goneParts) {
      const part = t.doc.ydoc.getMap<Y.Map<unknown>>("parts").get(String(g.element.props.partId));
      if (!part || added.length === 0) continue;
      const lines = listElements(getVariantElements(part)).filter((e) => e.type !== PART_TYPE);
      if (lines.length > 0 && matchStageOne(lines, added, g.element.x, g.element.y).length === lines.length) {
        edited.push({ id: exposeId(t, g.element.id), current: null, editedBy: g.edit.author, seq: g.edit.seq, kind: "delete" });
      }
    }
    // an element a human deleted inside a part: the stale text still has its line, and next to the (shorter) instance
    // it would come back as a plain screen element (D11)
    if (added.length > 0) {
      for (const inst of listElements(getVariantElements(t.variant)).filter((e) => e.type === PART_TYPE)) {
        const partId = String(inst.props.partId);
        const deleted = t.doc.humanDeletedSince(partContainerId(partId), PART_VARIANT, base);
        for (const [el] of matchStageOne(deleted.map((g) => g.element), added, inst.x, inst.y)) {
          const id = `${partContainerId(partId)}/${PART_VARIANT}/${el.id}`;
          if (edited.some((x) => x.id === id)) continue;
          const g = deleted.find((x) => x.element.id === el.id)!;
          edited.push({ id, current: null, editedBy: g.edit.author, seq: g.edit.seq, kind: "delete" });
        }
      }
    }
    if (edited.length > 0) throw new HumanEditedError(edited);
  };
}

/** D11: rejects the whole write when an element it would update or delete was changed by a human after `base`. */
export function writeWf(
  ctx: ToolContext,
  args: {
    screen?: string | undefined;
    variant?: string | undefined;
    part?: string | undefined;
    base: number;
    summary: string;
    text: string;
    comment_id?: string | undefined;
  },
): WriteWfResult {
  const doc = requireDoc(ctx);
  checkBase(doc, args.base);
  if (args.screen === undefined && args.part === undefined) throw new Error("pass `screen` (or `part`)");
  const t = resolveTarget(doc, args.screen, args.variant, args.part);
  let r: ReturnType<typeof applyWf>;
  try {
    r = withCall(ctx, doc, "llm_wf_write", args.summary, () =>
      applyWf(doc.ydoc, t.screenId, t.variantId, args.text, originOf(ctx), humanGuard(t, args.base)),
    );
  } catch (e) {
    if (!(e instanceof HumanEditedError)) throw e;
    touchLlm(t);
    return {
      ok: false,
      base: doc.baseSeq,
      diagnostics: [],
      formatted: e.message,
      humanEdited: e.ids,
      rejected: e.edits.map(({ id, current, editedBy, seq, kind }) => ({ id, current, editedBy, seq, kind })),
    };
  }
  if (!r.ok) {
    touchLlm(t);
    return { ok: false, base: doc.baseSeq, diagnostics: r.diagnostics, formatted: r.formatted };
  }
  touchLlm(t, [...r.applied.updated, ...r.newIds]);
  return {
    ok: true,
    applied: { updated: r.applied.updated.map((id) => exposeId(t, id)), added: r.applied.added, deleted: r.applied.deleted },
    newIds: r.newIds.map((id) => exposeId(t, id)),
    deleted: r.deleted.map((id) => exposeId(t, id)),
    base: doc.baseSeq,
    diagnostics: [],
    ...(args.comment_id !== undefined && commentExists(doc.ydoc, args.comment_id) ? { comment_id: args.comment_id } : {}),
  };
}
