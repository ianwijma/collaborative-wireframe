import type { ZodRawShape } from "zod";
import { readSuggestions } from "../model/comments.js";
import type { CommentEvent, HostedDoc } from "../server/host.js";
import type { ToolContext } from "./context.js";
import { McpContent, type ContentBlock } from "./content.js";
import { exportDescription, exportShape, exportTool } from "./tools/export.js";
import { readThreads } from "./threads.js";
import { listComments, listCommentsDescription, listCommentsShape, replyComment, replyCommentDescription, replyCommentShape, setCommentStatusDescription, setCommentStatusShape, setCommentStatusTool } from "./tools/comments.js";
import { listSuggestions, listSuggestionsDescription, listSuggestionsShape, suggest, suggestDescription, suggestShape } from "./tools/suggest.js";
import { waitForComments, waitForCommentsDescription, waitForCommentsShape } from "./tools/wait-for-comments.js";
import { editElements, editElementsDescription, editElementsShape } from "./tools/edit-elements.js";
import { getContext, getContextDescription, getContextShape } from "./tools/get-context.js";
import {
  checkpointDescription,
  checkpointShape,
  checkpointTool,
  restoreDescription,
  restoreShape,
  restoreTool,
  timeline,
  timelineDescription,
  timelineShape,
  undoDescription,
  undoShape,
  undoTool,
} from "./tools/history.js";
import { listElementTypesDescription, listElementTypesShape, listTypes } from "./tools/list-types.js";
import { openCanvas, openCanvasDescription, openCanvasShape } from "./tools/open-canvas.js";
import { manageParts, managePartsDescription, managePartsShape } from "./tools/manage-parts.js";
import { manageScreens, manageScreensDescription, manageScreensShape } from "./tools/manage-screens.js";
import { manageVariants, manageVariantsDescription, manageVariantsShape } from "./tools/manage-variants.js";
import { readCanvasDescription, readCanvasShape, readCanvasTool } from "./tools/read-canvas.js";
import { setStatus, setStatusDescription, setStatusShape } from "./tools/set-status.js";
import { writeWf, writeWfDescription, writeWfShape } from "./tools/write-wf.js";

export type TextResult = { content: ContentBlock[]; isError?: boolean };

export const COMMENTS_URI = "cw://comments";

/** A server-to-client MCP notification (resource update or log line); follower processes get them over `/ctl`. */
export type Notice = { kind: "updated" } | { kind: "log"; message: string };

type Args = Record<string, unknown>;

export interface ToolDef {
  name: string;
  description: string;
  shape: ZodRawShape;
  run(ctx: ToolContext, args: Args, signal?: AbortSignal): unknown;
}

function def<S extends ZodRawShape>(
  name: string,
  description: string,
  shape: S,
  run: (ctx: ToolContext, args: never, signal?: AbortSignal) => unknown,
): ToolDef {
  return { name, description, shape, run: run as ToolDef["run"] };
}

/** Every MCP tool of `cw`, in listing order. The host runs them, for its own client and for followers. */
export const TOOLS: ToolDef[] = [
  def("open_canvas", openCanvasDescription, openCanvasShape, (ctx, a) => openCanvas(ctx, a)),
  def("list_element_types", listElementTypesDescription, listElementTypesShape, () => listTypes()),
  def("read_canvas", readCanvasDescription, readCanvasShape, (ctx, a) => readCanvasTool(ctx, a)),
  def("manage_screens", manageScreensDescription, manageScreensShape, (ctx, a) => manageScreens(ctx, a)),
  def("manage_variants", manageVariantsDescription, manageVariantsShape, (ctx, a) => manageVariants(ctx, a)),
  def("manage_parts", managePartsDescription, managePartsShape, (ctx, a) => manageParts(ctx, a)),
  def("get_context", getContextDescription, getContextShape, (ctx) => getContext(ctx)),
  def("edit_elements", editElementsDescription, editElementsShape, (ctx, a) => editElements(ctx, a)),
  def("set_status", setStatusDescription, setStatusShape, (ctx, a) => setStatus(ctx, a)),
  def("write_wf", writeWfDescription, writeWfShape, (ctx, a) => writeWf(ctx, a)),
  def("wait_for_comments", waitForCommentsDescription, waitForCommentsShape, (ctx, a, signal) => waitForComments(ctx, a, signal)),
  def("list_comments", listCommentsDescription, listCommentsShape, (ctx, a) => listComments(ctx, a)),
  def("reply_comment", replyCommentDescription, replyCommentShape, (ctx, a) => replyComment(ctx, a)),
  def("set_comment_status", setCommentStatusDescription, setCommentStatusShape, (ctx, a) => setCommentStatusTool(ctx, a)),
  def("suggest", suggestDescription, suggestShape, (ctx, a) => suggest(ctx, a)),
  def("list_suggestions", listSuggestionsDescription, listSuggestionsShape, (ctx, a) => listSuggestions(ctx, a)),
  def("timeline", timelineDescription, timelineShape, (ctx, a) => timeline(ctx, a)),
  def("checkpoint", checkpointDescription, checkpointShape, (ctx, a) => checkpointTool(ctx, a)),
  def("restore", restoreDescription, restoreShape, (ctx, a) => restoreTool(ctx, a)),
  def("undo", undoDescription, undoShape, (ctx, a) => undoTool(ctx, a)),
  def("export", exportDescription, exportShape, (ctx, a) => exportTool(ctx, a)),
];

/** Small JSON text result (or the blocks of an `McpContent`); a thrown Error becomes an error result with its message. */
export async function wrapResult(fn: () => unknown, warning?: string): Promise<TextResult> {
  try {
    const result = await fn();
    // OQ-81: a process that does not save says so in every result (an extra block when the result is not an object)
    const note: ContentBlock[] = warning ? [{ type: "text", text: `warning: ${warning}` }] : [];
    if (result instanceof McpContent) return { content: [...result.content, ...note] };
    if (warning && typeof result === "object" && result !== null && !Array.isArray(result)) {
      return { content: [{ type: "text", text: JSON.stringify({ ...result, warning }) }] };
    }
    return { content: [{ type: "text", text: JSON.stringify(result) }, ...note] };
  } catch (e) {
    return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
  }
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** The log line of a comment event (D18). */
function eventMessage(doc: HostedDoc, e: CommentEvent): string {
  const threads = readThreads(doc);
  const thread = e.commentId ? threads.find((t) => t.id === e.commentId) : undefined;
  const suggestion = e.suggestionId ? readSuggestions(doc.ydoc).find((s) => s.id === e.suggestionId) : undefined;
  if (e.kind === "new") return `New comment ${thread?.n ?? "?"}: ${oneLine(thread?.body ?? "", 80)}`;
  if (e.kind === "reply") return `New reply on comment ${thread?.n ?? "?"}: ${oneLine(thread?.replies.at(-1)?.body ?? "", 80)}`;
  if (e.kind === "reopened") return `Comment ${thread?.n ?? "?"} was reopened: ${oneLine(thread?.body ?? "", 80)}`;
  return `Suggestion ${e.kind.slice("suggestion_".length)}: ${oneLine(suggestion?.summary ?? "", 80)}`;
}

/** The tools of one MCP client on the process that owns the data: its `ToolContext` plus the comment watch (D18). */
export class ToolSession {
  private watched: { name: string; off: () => void } | undefined;

  constructor(
    readonly ctx: ToolContext,
    private readonly notify: (n: Notice) => void,
  ) {}

  /** Only the active doc is watched: switching docs unsubscribes the old one. */
  watch(): void {
    const doc = this.ctx.activeDoc ? this.ctx.host.get(this.ctx.activeDoc) : undefined;
    if (!doc || this.watched?.name === doc.name) return;
    this.watched?.off();
    this.watched = {
      name: doc.name,
      off: doc.onCommentEvent((e) => {
        this.notify({ kind: "updated" });
        this.notify({ kind: "log", message: eventMessage(doc, e) });
      }),
    };
  }

  async call(name: string, args: Args, signal?: AbortSignal): Promise<TextResult> {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return { content: [{ type: "text", text: `unknown tool "${name}"` }], isError: true };
    return wrapResult(async () => {
      const r = await tool.run(this.ctx, args, signal);
      if (name === "open_canvas") this.watch();
      return r;
    }, this.ctx.host.warning);
  }

  /** The text of the `cw://comments` resource: every thread that is not resolved. */
  commentsJson(): string {
    const doc = this.ctx.activeDoc ? this.ctx.host.get(this.ctx.activeDoc) : undefined;
    const open = doc ? readThreads(doc).filter((t) => t.status !== "resolved") : [];
    return JSON.stringify(open);
  }

  dispose(): void {
    this.watched?.off();
    this.watched = undefined;
  }
}
