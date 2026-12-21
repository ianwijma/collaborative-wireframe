import { z } from "zod";
import { readComments, readSuggestions } from "../../model/comments.js";
import type { CommentEvent, CommentEventKind } from "../../server/host.js";
import { requireDoc, resolveTarget, touchLlm, type ToolContext } from "../context.js";
import { LISTEN_LOOP } from "../guidance.js";
import { readThreads, suggestionOut, type SuggestionOut, type ThreadOut } from "../threads.js";

export const waitForCommentsDescription =
  `Wait for comments people leave on the canvas for you. Returns {cursor, events:[{kind: "new"|"reply"|"reopened"|"suggestion_applied"|"suggestion_dismissed"|"suggestion_stale", comment?, suggestion?}], hint}. ` +
  "A comment is a thread: {id, n (pin number), body, status, region, elementIds, replies, orphaned, suggestions}. " +
  "Without `since` the first call of a session returns at once with every open comment for you (and every working one a person replied to last); later calls continue where the last one ended. " +
  `Waits up to timeout_s (default 50, 1 to 300) and then returns no events: just call it again. ${LISTEN_LOOP}`;

export const waitForCommentsShape = {
  since: z.number().int().min(0).optional().describe("`cursor` of the last result; default: where this session's last call ended"),
  timeout_s: z.number().min(1).max(300).default(50).describe("Seconds to wait for an event (1 to 300, default 50)"),
  screen: z.string().optional().describe("Only events of this screen (id or name)"),
};

export interface CommentEventOut {
  kind: CommentEventKind;
  comment?: ThreadOut;
  suggestion?: SuggestionOut;
}

export interface WaitForCommentsResult {
  cursor: number;
  events: CommentEventOut[];
  hint: string;
}

const TIMEOUT_HINT = "No new comments. Call wait_for_comments again to keep listening.";
const WORK_HINT =
  'For each comment: set_comment_status "working", read_canvas with scope {comment}, change the canvas, reply_comment with status "resolved", then call wait_for_comments again.';

/** Events that make a first call return at once: open comments for the LLM, and working ones a human answered last. */
function backlogEvents(ctx: ToolContext): CommentEvent[] {
  const doc = requireDoc(ctx);
  const at = Date.now();
  return readComments(doc.ydoc)
    .filter((c) => {
      if (c.assignee !== "llm") return false;
      if (c.status === "open") return true;
      return c.status === "working" && c.replies.at(-1)?.author.kind === "human";
    })
    .map((c) => ({ cursor: doc.commentCursor, kind: "new" as const, commentId: c.id, at }));
}

export async function waitForComments(
  ctx: ToolContext,
  args: { since?: number | undefined; timeout_s?: number | undefined; screen?: string | undefined },
  signal?: AbortSignal,
): Promise<WaitForCommentsResult> {
  const doc = requireDoc(ctx);
  touchLlm({ doc });
  const screenId = args.screen === undefined ? undefined : resolveTarget(doc, args.screen).screenId;
  const timeoutMs = Math.min(300, Math.max(1, args.timeout_s ?? 50)) * 1000;
  const deadline = Date.now() + timeoutMs;

  const threads = () => new Map(readThreads(doc).map((t) => [t.id, t]));
  /** deduped per comment/suggestion (the latest kind wins), in the order of their last event */
  const toOut = (raw: CommentEvent[]): CommentEventOut[] => {
    const latest = new Map<string, CommentEvent>();
    for (const e of raw) {
      const key = e.suggestionId ? `s:${e.suggestionId}` : `c:${e.commentId}`;
      const prev = latest.get(key);
      latest.delete(key);
      // a comment that is new in this batch stays "new" (with its latest thread)
      latest.set(key, prev?.kind === "new" && !e.suggestionId ? { ...e, kind: "new" } : e);
    }
    const byThread = threads();
    const suggestions = new Map(readSuggestions(doc.ydoc).map((s) => [s.id, s]));
    const out: CommentEventOut[] = [];
    for (const e of latest.values()) {
      const comment = e.commentId ? byThread.get(e.commentId) : undefined;
      const s = e.suggestionId ? suggestions.get(e.suggestionId) : undefined;
      if (e.suggestionId ? !s : !comment) continue;
      if (screenId !== undefined && (s?.screen ?? comment?.screen) !== screenId) continue;
      out.push({ kind: e.kind, ...(comment ? { comment } : {}), ...(s ? { suggestion: suggestionOut(s) } : {}) });
    }
    return out;
  };

  const known = ctx.commentCursor?.doc === doc.name ? ctx.commentCursor.cursor : undefined;
  let since = args.since ?? known;
  // a cursor from another doc (or the future) would skip events: treat it as missing
  if (since !== undefined && since > doc.commentCursor) since = undefined;
  /** a `screen` filter must not move the session cursor past events of other screens */
  const remember = (cursor: number): void => {
    if (screenId === undefined && !signal?.aborted) ctx.commentCursor = { doc: doc.name, cursor };
  };
  const end = doc.beginListen();
  try {
    if (since === undefined) {
      since = doc.commentCursor;
      const first = toOut(backlogEvents(ctx));
      if (first.length > 0) {
        remember(since);
        return { cursor: since, events: first, hint: WORK_HINT };
      }
    }
    for (;;) {
      const r = await doc.waitForEvents(since, Math.max(0, deadline - Date.now()), signal);
      const events = toOut(r.events);
      remember(r.cursor);
      if (events.length > 0) return { cursor: r.cursor, events, hint: WORK_HINT };
      // events of another screen only: go on waiting for the rest of the time
      if (r.events.length > 0 && !signal?.aborted && Date.now() < deadline) {
        since = r.cursor;
        continue;
      }
      return { cursor: r.cursor, events: [], hint: TIMEOUT_HINT };
    }
  } finally {
    end();
  }
}
