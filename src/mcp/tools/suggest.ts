import * as Y from "yjs";
import { z } from "zod";
import type { Diagnostic } from "../../iw/types.js";
import { addSuggestion, readSuggestions, type SuggestionStatus } from "../../model/comments.js";
import { PART_TYPE } from "../../catalog/catalog.js";
import { canvasSize } from "../../catalog/docking.js";
import { elementToPlain, getVariant, getVariantCanvas, getVariantElements, listElements } from "../../model/doc.js";
import { applyOps, diffToOps, OpError, type EditOp } from "../../model/ops.js";
import type { Element } from "../../model/types.js";
import { applyWf } from "../../wf/apply.js";
import {
  HumanEditedError,
  checkBase,
  humanEditsSince,
  localId,
  originOf,
  requireDoc,
  resolveTarget,
  touchLlm,
  withCall,
  type Target,
  type ToolContext,
} from "../context.js";
import { LLM_AUTHOR, suggestionOut, threadById, type SuggestionOut } from "../threads.js";
import { opSchema } from "./edit-elements.js";
import { humanGuard } from "./write-wf.js";

export const suggestDescription =
  "Propose a change without making it (to a screen/variant, or to a part with `part`): use it when the change would alter work a person did not ask you to touch. They see it on the canvas and Apply or Dismiss it; the canvas does not change until they apply. " +
  'Give exactly one of `ops` (same ops and "<screen>/<variant>/<id>" ids as edit_elements) or `text` (the full .wf of the screen/variant, like write_wf). Pass the `base` of your last read_canvas. ' +
  "`comment_id` links it to the comment it answers; without `screen` the comment's screen/variant is used. wait_for_comments tells you when it is applied, dismissed or stale. Returns {ok:true, suggestion_id, ops_count}, or {ok:false, diagnostics, formatted} when the .wf text has IW diagnostics.";

export const suggestShape = {
  screen: z.string().optional().describe("Screen id or name; default: the comment's screen, else the first screen"),
  variant: z.string().optional().describe("Variant id or name; default: main (or the comment's)"),
  part: z.string().optional().describe("Part id or name: suggest a change to a shared part instead of a screen"),
  base: z.number().int().describe("`base` of your last read_canvas"),
  summary: z.string().min(1).describe("One line the person reads on the Apply card"),
  comment_id: z.string().optional().describe("The comment this answers"),
  ops: z.array(opSchema).min(1).optional().describe("Ops like edit_elements"),
  text: z.string().optional().describe("The complete .wf text of the screen/variant"),
};

export type SuggestResult =
  | { ok: true; suggestion_id: string; ops_count: number }
  | { ok: false; base: number; diagnostics: Diagnostic[]; formatted: string };

/** A copy of the doc to try changes on. */
function cloneDoc(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

/** The ops with bare element ids (the LLM sends `<screen>/<variant>/<id>`). A part instance gets its part's size, so it applies the same later. */
function bareOps(t: Target, ops: readonly EditOp[]): EditOp[] {
  return ops.map((op): EditOp => {
    if (op.op === "add") {
      const size = op.type.toLowerCase() === PART_TYPE ? partSizeOf(t.doc.ydoc, String(op.props?.partId)) : undefined;
      const sized = size ? { ...op, w: size.w, h: size.h } : op;
      return sized.above_id === undefined ? sized : { ...sized, above_id: localId(t, sized.above_id) };
    }
    if (op.op === "update") return { ...op, id: localId(t, op.id) };
    if (op.op === "delete") return { ...op, id: localId(t, op.id) };
    return { ...op, id: localId(t, op.id), ...(op.above_id !== undefined ? { above_id: localId(t, op.above_id) } : {}) };
  });
}

function partSizeOf(doc: Y.Doc, partId: string): { w: number; h: number } | undefined {
  const part = doc.getMap<Y.Map<unknown>>("parts").get(partId);
  return part ? canvasSize(getVariantCanvas(part)) : undefined;
}

/** One call = one entry (kind `system`, hidden in the UI timeline) with the `summary`; applying it later is `suggestion_apply` (the host sees the status change). */
export function suggest(ctx: ToolContext, args: Parameters<typeof suggestBody>[1]): SuggestResult {
  return withCall(ctx, requireDoc(ctx), "system", args.summary, () => suggestBody(ctx, args));
}

function suggestBody(
  ctx: ToolContext,
  args: {
    screen?: string | undefined;
    variant?: string | undefined;
    part?: string | undefined;
    base: number;
    summary: string;
    comment_id?: string | undefined;
    ops?: EditOp[] | undefined;
    text?: string | undefined;
  },
): SuggestResult {
  const doc = requireDoc(ctx);
  if ((args.ops === undefined) === (args.text === undefined)) throw new Error("pass exactly one of `ops` or `text`");
  checkBase(doc, args.base);
  const comment = args.comment_id === undefined ? undefined : threadById(doc, args.comment_id);
  const t =
    args.screen === undefined && args.part === undefined && comment
      ? resolveTarget(doc, comment.screen, comment.variant)
      : resolveTarget(doc, args.screen, args.variant, args.part);
  const realMap = getVariantElements(t.variant);

  let ops: EditOp[];
  const scratch = cloneDoc(doc.ydoc);
  try {
    if (args.ops !== undefined) {
      ops = bareOps(t, args.ops);
      // a dry run: every op must work, none is touched by a human after `base`
      const res = applyOps(scratch, t.screenId, t.variantId, ops, "suggest:dry-run", {
        partSize: (partId) => partSizeOf(scratch, partId),
        guard: (id) => {
          const [edit] = humanEditsSince(t, [id], args.base);
          if (edit) {
            throw new OpError(
              `${edit.id} was ${edit.current === null ? "deleted" : "changed"} by a human after your last read (base ${args.base}); call read_canvas again`,
            );
          }
        },
      });
      const bad = res.outcomes.filter((o) => o.error);
      if (bad.length > 0) {
        throw new Error(`nothing was stored; ${bad.map((o) => `op ${o.index} (${o.op}): ${o.error!.message}`).join("; ")}`);
      }
    } else {
      let r: ReturnType<typeof applyWf>;
      try {
        r = applyWf(scratch, t.screenId, t.variantId, args.text!, "suggest:dry-run", humanGuard(t, args.base));
      } catch (e) {
        if (e instanceof HumanEditedError) throw new Error(`nothing was stored; ${e.message}`);
        throw e;
      }
      if (!r.ok) return { ok: false, base: doc.baseSeq, diagnostics: r.diagnostics, formatted: r.formatted };
      const scratchVariant = getVariant(scratch, t.screenId, t.variantId)!;
      if (JSON.stringify(getVariantCanvas(scratchVariant)) !== JSON.stringify(getVariantCanvas(t.variant))) {
        throw new Error("suggestions can't change the canvas size or style; use write_wf for that");
      }
      const after = listElements(getVariantElements(scratchVariant));
      ops = diffToOps(listElements(realMap), after);
    }
  } finally {
    scratch.destroy();
  }
  if (ops.length === 0) throw new Error("this suggestion changes nothing");

  const before: Record<string, Element> = {};
  const record = (id: string | undefined): void => {
    const m = id === undefined ? undefined : realMap.get(id);
    if (id !== undefined && m) before[id] = elementToPlain(m);
  };
  for (const op of ops) {
    // an `above_id` target counts too: if it is deleted or changed, the suggestion is stale
    if (op.op === "add") record(op.above_id);
    else {
      record(op.id);
      if (op.op === "reorder") record(op.above_id);
    }
  }
  const id = addSuggestion(
    doc.ydoc,
    {
      author: LLM_AUTHOR,
      screen: t.screenId,
      variant: t.variantId,
      summary: args.summary,
      ops,
      before,
      base: args.base,
      commentId: comment?.id ?? null,
    },
    originOf(ctx),
  );
  touchLlm(t);
  return { ok: true, suggestion_id: id, ops_count: ops.length };
}

export const listSuggestionsDescription =
  'Your suggestions: [{id, status: "pending"|"applied"|"dismissed"|"stale", summary, screen, variant, comment_id, ops_count, decided_by}]. Default: all.';

export const listSuggestionsShape = {
  status: z.enum(["pending", "applied", "dismissed", "stale"]).optional().describe("Only suggestions with this status"),
};

export function listSuggestions(ctx: ToolContext, args: { status?: SuggestionStatus | undefined }): SuggestionOut[] {
  const doc = requireDoc(ctx);
  touchLlm({ doc });
  return readSuggestions(doc.ydoc)
    .filter((s) => s.author.kind === "llm" && (args.status === undefined || s.status === args.status))
    .map(suggestionOut);
}
