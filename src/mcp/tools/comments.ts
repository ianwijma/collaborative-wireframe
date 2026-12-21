import { z } from "zod";
import { addReply, setCommentStatus, type CommentStatus } from "../../model/comments.js";
import { originOf, requireDoc, resolveTarget, touchLlm, type ToolContext } from "../context.js";
import { LLM_AUTHOR, readThreads, threadById, type ThreadOut } from "../threads.js";

const statusEnum = z.enum(["open", "working", "resolved"]);

export const listCommentsDescription =
  'The comment threads on the canvas: [{id, n (pin number), screen, variant, region, elementIds (as read_canvas returns them; may be empty), body, status: "open"|"working"|"resolved", assignee, replies, orphaned, containerGone, suggestions}]. containerGone: the screen or part of the comment was deleted; the thread was resolved by that and stays for reading. Default: every thread that is not resolved. wait_for_comments tells you about new ones; use this to see them all.';

export const listCommentsShape = {
  status: statusEnum.optional().describe("Only threads with this status"),
  screen: z.string().optional().describe("Only threads of this screen (id or name)"),
};

export function listComments(ctx: ToolContext, args: { status?: CommentStatus | undefined; screen?: string | undefined }): ThreadOut[] {
  const doc = requireDoc(ctx);
  touchLlm({ doc });
  const screenId = args.screen === undefined ? undefined : resolveTarget(doc, args.screen).screenId;
  return readThreads(doc).filter(
    (t) => (args.status === undefined ? t.status !== "resolved" : t.status === args.status) && (screenId === undefined || t.screen === screenId),
  );
}

export const replyCommentDescription =
  'Answer a comment as Claude. `body`: one line about what you did, or your question. `status` (optional, same step): "resolved" when the request is done, "open" when you ask a question and wait for the answer. A person who replies on a resolved thread reopens it. Returns the updated thread.';

export const replyCommentShape = {
  comment_id: z.string().describe("`id` of the comment"),
  body: z.string().min(1).describe("Your reply"),
  status: statusEnum.optional().describe('New status of the thread, usually "resolved"'),
};

export function replyComment(ctx: ToolContext, args: { comment_id: string; body: string; status?: CommentStatus | undefined }): ThreadOut {
  const doc = requireDoc(ctx);
  threadById(doc, args.comment_id);
  const origin = originOf(ctx);
  doc.ydoc.transact(() => {
    addReply(doc.ydoc, args.comment_id, LLM_AUTHOR, args.body, origin);
    if (args.status !== undefined) setCommentStatus(doc.ydoc, args.comment_id, args.status, origin);
  }, origin);
  touchLlm({ doc });
  return threadById(doc, args.comment_id);
}

export const setCommentStatusDescription =
  'Set the status of a comment: "working" when you start on it (people see an orange pin), "resolved" when done, "open" to hand it back. Returns the updated thread.';

export const setCommentStatusShape = {
  comment_id: z.string().describe("`id` of the comment"),
  status: statusEnum,
};

export function setCommentStatusTool(ctx: ToolContext, args: { comment_id: string; status: CommentStatus }): ThreadOut {
  const doc = requireDoc(ctx);
  threadById(doc, args.comment_id);
  setCommentStatus(doc.ydoc, args.comment_id, args.status, originOf(ctx));
  touchLlm({ doc });
  return threadById(doc, args.comment_id);
}
