import { z } from "zod";
import type { Diagnostic } from "../../iw/types.js";
import { commentExists } from "../../model/comments.js";
import { applyWf } from "../../wf/apply.js";
import { matchElements } from "../../wf/match.js";
import {
  HumanEditedError,
  checkBase,
  exposeId,
  humanEditsSince,
  originOf,
  requireDoc,
  resolveTarget,
  touchLlm,
  type HumanEdit,
  type Target,
  type ToolContext,
} from "../context.js";

export const writeWfDescription =
  "Big changes: send the full .wf of one screen/variant. Element ids are kept by matching (same type + label + position), new elements get new ids, the rest is deleted. All or nothing: any IW diagnostic (syntax, overlap, outside, text-overflow, hidden) or unsupported statement (use, g, z) rejects the write; fix the text and send it again. Returns {ok:true, applied:{updated, added, deleted}, newIds, deleted, base, diagnostics:[]} or {ok:false, diagnostics, formatted}. Call set_status(true) when you start a task and set_status(false) when you are done.";

export const writeWfShape = {
  screen: z.string().describe("Screen id or name"),
  variant: z.string().optional().describe("Variant id or name; default: main"),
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
  return (touched, added) => {
    const edited = humanEditsSince(t, touched, base);
    // a stale line the human deleted after `base` would come back as an add: reject it too
    const gone = t.doc.humanDeletedSince(t.screenId, t.variantId, base);
    if (gone.length > 0 && added.length > 0) {
      const hits = matchElements(
        gone.map((g) => g.element),
        added,
      );
      for (const [id] of hits.matched) {
        const g = gone.find((x) => x.element.id === id)!;
        edited.push({ id: exposeId(t, id), current: null, editedBy: g.edit.author, seq: g.edit.seq, kind: "delete" });
      }
    }
    if (edited.length > 0) throw new HumanEditedError(edited);
  };
}

/** D11: rejects the whole write when an element it would update or delete was changed by a human after `base`. */
export function writeWf(
  ctx: ToolContext,
  args: { screen: string; variant?: string | undefined; base: number; summary: string; text: string; comment_id?: string | undefined },
): WriteWfResult {
  const doc = requireDoc(ctx);
  checkBase(doc, args.base);
  const t = resolveTarget(doc, args.screen, args.variant);
  let r: ReturnType<typeof applyWf>;
  try {
    r = applyWf(doc.ydoc, t.screenId, t.variantId, args.text, originOf(ctx), humanGuard(t, args.base));
  } catch (e) {
    if (!(e instanceof HumanEditedError)) throw e;
    touchLlm(t);
    return {
      ok: false,
      base: doc.seq,
      diagnostics: [],
      formatted: e.message,
      humanEdited: e.ids,
      rejected: e.edits.map(({ id, current, editedBy, seq, kind }) => ({ id, current, editedBy, seq, kind })),
    };
  }
  if (!r.ok) {
    touchLlm(t);
    return { ok: false, base: doc.seq, diagnostics: r.diagnostics, formatted: r.formatted };
  }
  touchLlm(t, [...r.applied.updated, ...r.newIds]);
  return {
    ok: true,
    applied: { updated: r.applied.updated.map((id) => exposeId(t, id)), added: r.applied.added, deleted: r.applied.deleted },
    newIds: r.newIds.map((id) => exposeId(t, id)),
    deleted: r.deleted.map((id) => exposeId(t, id)),
    base: doc.seq,
    diagnostics: [],
    ...(args.comment_id !== undefined && commentExists(doc.ydoc, args.comment_id) ? { comment_id: args.comment_id } : {}),
  };
}
