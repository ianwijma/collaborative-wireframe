import { z } from "zod";
import type { Diagnostic } from "../../iw/types.js";
import { applyWf } from "../../wf/apply.js";
import { exposeId, originOf, requireDoc, resolveTarget, type ToolContext } from "../context.js";

export const writeWfDescription =
  "Big changes: send the full .wf of one screen/variant. Element ids are kept by matching (same type + label + position), new elements get new ids, the rest is deleted. All or nothing: any IW diagnostic (syntax, overlap, outside, text-overflow, hidden) or unsupported statement (use, g, z) rejects the write; fix the text and send it again. Returns {ok:true, applied:{updated, added, deleted}, newIds, deleted, base, diagnostics:[]} or {ok:false, diagnostics, formatted}.";

export const writeWfShape = {
  screen: z.string().describe("Screen id or name"),
  variant: z.string().optional().describe("Variant id or name; default: main"),
  base: z.number().int().describe("`base` of your last read_canvas"),
  summary: z.string().describe("One line: what this change does"),
  text: z.string().describe("The complete .wf text"),
};

export type WriteWfResult =
  | { ok: false; base: number; diagnostics: Diagnostic[]; formatted: string }
  | {
      ok: true;
      applied: { updated: string[]; added: number; deleted: number };
      newIds: string[];
      deleted: string[];
      base: number;
      diagnostics: Diagnostic[];
    };

/** M1: `base` is accepted but a stale base is not rejected (M2). */
export function writeWf(
  ctx: ToolContext,
  args: { screen: string; variant?: string | undefined; base: number; summary: string; text: string },
): WriteWfResult {
  const doc = requireDoc(ctx);
  const t = resolveTarget(doc, args.screen, args.variant);
  const r = applyWf(doc.ydoc, t.screenId, t.variantId, args.text, originOf(ctx));
  if (!r.ok) return { ok: false, base: doc.seq, diagnostics: r.diagnostics, formatted: r.formatted };
  return {
    ok: true,
    applied: { updated: r.applied.updated.map((id) => exposeId(t, id)), added: r.applied.added, deleted: r.applied.deleted },
    newIds: r.newIds.map((id) => exposeId(t, id)),
    deleted: r.deleted.map((id) => exposeId(t, id)),
    base: doc.seq,
    diagnostics: [],
  };
}
