import { z } from "zod";
import {
  allContainers,
  checkpoint,
  inverseOps,
  listCheckpoints,
  listEntries,
  loadPoint,
  markUndone,
  newestOwnUndo,
  restoreOps,
  withUndoOf,
  type CheckpointOut,
  type ContainerOps,
  type EntryOut,
  type RestoreSource,
} from "../../history/engine.js";
import { applyWrites } from "../../history/plan.js";
import { addSuggestion } from "../../model/comments.js";
import { getVariant } from "../../model/doc.js";
import type { Element } from "../../model/types.js";
import type { HostedDoc } from "../../server/host.js";
import { originOf, requireDoc, resolveScreenId, resolveTarget, touchLlm, withCall, type ToolContext } from "../context.js";
import { LLM_AUTHOR } from "../threads.js";

/** Newest checkpoints a `timeline` result lists */
const MAX_CHECKPOINTS = 50;

export const timelineDescription =
  'The history of the canvas, newest first: {base, entries: [{entry, author: {id, name, kind}, at, screen, variant, summary, kind, undoable}], checkpoints: [{id, name, kind: "manual"|"auto"|"pre_llm_edit", at_seq, created_at}]}. An entry is one person\'s changes within 2 s, or one of your tool calls. `since` = only entries after this entry number; `screen` = one screen (id or name); `author` = an author id, a name, "llm" or "human". `undoable: false` = too old to undo, restore or preview. Pass an entry number or checkpoint id to `restore`.';

export const timelineShape = {
  since: z.number().int().min(0).optional().describe("Only entries after this entry number"),
  limit: z.number().int().min(1).max(200).optional().describe("How many entries to return (default 50)"),
  screen: z.string().optional().describe("Only entries on this screen (id or name)"),
  author: z.string().optional().describe('Only entries of this author: an id ("llm:claude-code"), a display name, "llm" or "human"'),
};

export interface TimelineResult {
  base: number;
  entries: EntryOut[];
  checkpoints: CheckpointOut[];
}

export function timeline(
  ctx: ToolContext,
  args: { since?: number | undefined; limit?: number | undefined; screen?: string | undefined; author?: string | undefined },
): TimelineResult {
  const doc = requireDoc(ctx);
  touchLlm({ doc });
  let screen: string | undefined;
  if (args.screen !== undefined) {
    try {
      screen = resolveScreenId(doc, args.screen);
    } catch {
      // a deleted screen is still a screen id in the history
      screen = args.screen;
    }
  }
  const entries = listEntries(doc, {
    limit: args.limit ?? 50,
    structure: true,
    ...(args.since !== undefined ? { since: args.since } : {}),
    ...(screen !== undefined ? { screen } : {}),
    ...(args.author !== undefined ? { author: args.author } : {}),
  });
  return { base: doc.baseSeq, entries, checkpoints: listCheckpoints(doc).slice(0, MAX_CHECKPOINTS) };
}

export const checkpointDescription =
  "Save the whole canvas as a named checkpoint to come back to later (restore). Returns {id, name, at_seq}. A checkpoint is also made automatically before your edits and every 10 minutes of activity.";

export const checkpointShape = {
  name: z.string().min(1).describe('Short name, e.g. "before the new header"'),
};

export function checkpointTool(ctx: ToolContext, args: { name: string }): { id: string; name: string; at_seq: number } {
  const doc = requireDoc(ctx);
  touchLlm({ doc });
  return checkpoint(ctx.host, doc.name, { name: args.name, author: originOf(ctx), kind: "manual" });
}

export const restoreDescription =
  "Bring the canvas (or one screen/variant, or one part) back to a checkpoint (`checkpoint` id or name) or to the state after an timeline `entry`. People's work is protected: this never changes the canvas, it posts a suggestion per screen/variant that differs, which a person applies or dismisses. " +
  "Without `screen`/`part` every screen, variant and part is compared; with `screen` and no `variant` the screen's main variant. Screens and variants deleted since are not recreated; canvas size/style differences are not part of a suggestion. Returns {suggestions: [{id, screen, variant, ops_count}], note?}.";

export const restoreShape = {
  checkpoint: z.string().optional().describe("Checkpoint id or name (see timeline)"),
  entry: z.number().int().min(1).optional().describe("Timeline entry number: the state right after that entry"),
  screen: z.string().optional().describe("Screen id or name; default: every screen"),
  variant: z.string().optional().describe("Variant id or name (with screen); default: the main variant"),
  part: z.string().optional().describe("Part id or name: restore a shared part"),
  summary: z.string().min(1).describe("One line the person reads on the Apply card"),
};

export interface RestoreToolResult {
  suggestions: Array<{ id: string; screen: string; variant: string; ops_count: number }>;
  note?: string;
}

/** The elements the ops name, as they are now (a suggestion's stale check, like `suggest`). */
function beforeOf(c: ContainerOps): Record<string, Element> {
  const before: Record<string, Element> = {};
  const record = (id: string | undefined): void => {
    const e = id === undefined ? undefined : c.current.get(id);
    if (id !== undefined && e) before[id] = e;
  };
  for (const op of c.ops) {
    if (op.op === "add") record(op.above_id);
    else {
      record(op.id);
      if (op.op === "reorder") record(op.above_id);
    }
  }
  return before;
}

function post(ctx: ToolContext, doc: HostedDoc, c: ContainerOps, summary: string): { id: string; screen: string; variant: string; ops_count: number } {
  const id = addSuggestion(
    doc.ydoc,
    { author: LLM_AUTHOR, screen: c.screen, variant: c.variant, summary, ops: c.ops, before: beforeOf(c), base: doc.baseSeq, commentId: null },
    originOf(ctx),
  );
  return { id, screen: c.screen, variant: c.variant, ops_count: c.ops.length };
}

/** D11 / D25: an LLM restore is always a suggestion, one per screen/variant that differs. */
export function restoreTool(
  ctx: ToolContext,
  args: {
    checkpoint?: string | undefined;
    entry?: number | undefined;
    screen?: string | undefined;
    variant?: string | undefined;
    part?: string | undefined;
    summary: string;
  },
): RestoreToolResult {
  const doc = requireDoc(ctx);
  if ((args.checkpoint === undefined) === (args.entry === undefined)) throw new Error("pass exactly one of `checkpoint` or `entry`");
  const source: RestoreSource = args.checkpoint !== undefined ? { checkpoint: args.checkpoint } : { entry: args.entry! };
  const explicit = args.screen !== undefined || args.variant !== undefined || args.part !== undefined;
  const t = explicit ? resolveTarget(doc, args.screen, args.variant, args.part) : undefined;
  return withCall(ctx, doc, "system", args.summary, () => {
    const point = loadPoint(doc, source);
    try {
      const list = t ? [{ screen: t.screenId, variant: t.variantId }] : allContainers(doc.ydoc);
      if (t && !getVariant(point.ydoc, t.screenId, t.variantId)) throw new Error("that screen/variant did not exist at that point");
      const found: ContainerOps[] = [];
      for (const c of list) {
        const ops = restoreOps(doc.ydoc, point.ydoc, c.screen, c.variant);
        if (ops) found.push(ops);
      }
      touchLlm(t ? { doc, screenId: t.screenId, variantId: t.variantId } : { doc });
      if (found.length === 0) return { suggestions: [], note: "nothing differs from that point" };
      const suggestions = found.map((c) => post(ctx, doc, c, found.length > 1 ? `${args.summary} (${c.screen}/${c.variant})` : args.summary));
      return {
        suggestions,
        note: "a person applies or dismisses each suggestion; wait_for_comments tells you when they do",
      };
    } finally {
      point.ydoc.destroy();
    }
  });
}

export const undoDescription =
  "Undo your own newest change (never a person's). Per element key: only values you set and nobody changed since go back. Returns {undone: {entry, summary}, skipped: [{id, keys}]}. If a person changed any of the elements after your change, nothing is applied: the undo is posted as a suggestion instead ({suggestion: id}) that they apply or dismiss. {undone: null} = nothing of yours to undo.";

export const undoShape = {
  summary: z.string().optional().describe('One line for the timeline; default "Undo: <summary of the undone change>"'),
};

export interface UndoToolResult {
  undone: { entry: number; summary: string } | null;
  skipped: Array<{ id: string; keys: string[] }>;
  suggestion?: string;
  suggestions?: Array<{ id: string; screen: string; variant: string; ops_count: number }>;
  note?: string;
}

/** D11: the LLM undoes only its own entries; when a human touched the elements since, the undo becomes a suggestion. */
export function undoTool(ctx: ToolContext, args: { summary?: string | undefined }): UndoToolResult {
  const doc = requireDoc(ctx);
  touchLlm({ doc });
  const author = originOf(ctx);
  const c = newestOwnUndo(doc, author);
  if (!c) return { undone: null, skipped: [], note: "nothing of yours to undo" };
  const label = (c.diff.summary ?? "").replace(/^(Undo|Redo): /, "");
  const summary = args.summary ?? `Undo: ${label || `entry ${c.row.entry}`}`;
  const exposed = c.plan.skipped.map((s) => ({ id: `${s.container}/${s.id}`, keys: s.keys }));
  if (c.plan.conflictsWithHuman) {
    const inverse = inverseOps(doc, c.diff);
    if (inverse.length === 0) return { undone: null, skipped: exposed, note: "a person changed these elements since; there is nothing left to propose" };
    const suggestions = withCall(ctx, doc, "system", summary, () => inverse.map((o) => post(ctx, doc, o, inverse.length > 1 ? `${summary} (${o.screen}/${o.variant})` : summary)));
    // asking again must not post the same suggestion twice
    markUndone(doc, c.row.entry);
    return {
      undone: null,
      skipped: [],
      suggestion: suggestions[0]!.id,
      suggestions,
      note: "a person changed these elements after your change, so the undo is a suggestion for them to apply or dismiss",
    };
  }
  withUndoOf(doc, c.row.entry, () => withCall(ctx, doc, "undo", summary, () => applyWrites(doc.ydoc, c.plan.writes, author)));
  markUndone(doc, c.row.entry);
  return { undone: { entry: c.row.entry, summary }, skipped: exposed };
}
