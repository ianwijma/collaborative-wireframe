import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SubscribeRequestSchema, UnsubscribeRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readSuggestions } from "../model/comments.js";
import { DocHost, type CommentEvent, type DocHostOptions, type HostedDoc } from "../server/host.js";
import type { ToolContext } from "./context.js";
import { LISTEN_PROMPT, SERVER_INSTRUCTIONS } from "./guidance.js";
import { readThreads } from "./threads.js";
import { listComments, listCommentsDescription, listCommentsShape, replyComment, replyCommentDescription, replyCommentShape, setCommentStatusDescription, setCommentStatusShape, setCommentStatusTool } from "./tools/comments.js";
import { listSuggestions, listSuggestionsDescription, listSuggestionsShape, suggest, suggestDescription, suggestShape } from "./tools/suggest.js";
import { waitForComments, waitForCommentsDescription, waitForCommentsShape } from "./tools/wait-for-comments.js";
import { editElements, editElementsDescription, editElementsShape } from "./tools/edit-elements.js";
import { getContext, getContextDescription, getContextShape } from "./tools/get-context.js";
import { listElementTypesDescription, listElementTypesShape, listTypes } from "./tools/list-types.js";
import { openCanvas, openCanvasDescription, openCanvasShape } from "./tools/open-canvas.js";
import { manageParts, managePartsDescription, managePartsShape } from "./tools/manage-parts.js";
import { manageScreens, manageScreensDescription, manageScreensShape } from "./tools/manage-screens.js";
import { manageVariants, manageVariantsDescription, manageVariantsShape } from "./tools/manage-variants.js";
import { readCanvasDescription, readCanvasShape, readCanvasTool } from "./tools/read-canvas.js";
import { setStatus, setStatusDescription, setStatusShape } from "./tools/set-status.js";
import { writeWf, writeWfDescription, writeWfShape } from "./tools/write-wf.js";

type TextResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** Small JSON text result; a thrown Error becomes an error result with its message. */
async function wrap(fn: () => unknown): Promise<TextResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await fn()) }] };
  } catch (e) {
    return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
  }
}

export function createContext(opts: DocHostOptions = {}): ToolContext {
  return { host: new DocHost(opts), session: randomBytes(3).toString("hex") };
}

export const COMMENTS_URI = "cw://comments";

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

/** The MCP server with all tools (M1 + get_context + comments), bound to `ctx`. */
export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: "cw", version: "0.1.0" },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { resources: { subscribe: true, listChanged: true }, logging: {} } },
  );

  // D18: every comment event of a doc the LLM opened becomes a resource update and a log message
  // only the active doc is watched: switching docs unsubscribes the old one
  let watched: { name: string; off: () => void } | undefined;
  const watch = (): void => {
    const doc = ctx.activeDoc ? ctx.host.get(ctx.activeDoc) : undefined;
    if (!doc || watched?.name === doc.name) return;
    watched?.off();
    watched = {
      name: doc.name,
      off: doc.onCommentEvent((e) => {
        server.server.sendResourceUpdated({ uri: COMMENTS_URI }).catch(() => undefined);
        server.sendLoggingMessage({ level: "info", logger: "cw", data: eventMessage(doc, e) }).catch(() => undefined);
      }),
    };
  };
  server.server.onclose = () => {
    watched?.off();
    watched = undefined;
  };
  server.server.setRequestHandler(SubscribeRequestSchema, () => ({}));
  server.server.setRequestHandler(UnsubscribeRequestSchema, () => ({}));

  server.registerResource(
    "comments",
    COMMENTS_URI,
    { title: "Open comments", description: "Every comment thread on the open canvas that is not resolved", mimeType: "application/json" },
    () => {
      const doc = ctx.activeDoc ? ctx.host.get(ctx.activeDoc) : undefined;
      const open = doc ? readThreads(doc).filter((t) => t.status !== "resolved") : [];
      return { contents: [{ uri: COMMENTS_URI, mimeType: "application/json", text: JSON.stringify(open) }] };
    },
  );
  server.registerPrompt(
    "listen",
    { title: "Listen for canvas comments", description: "Listen for canvas comments and work on them" },
    () => ({ messages: [{ role: "user", content: { type: "text", text: LISTEN_PROMPT } }] }),
  );

  server.registerTool(
    "open_canvas",
    { description: openCanvasDescription, inputSchema: openCanvasShape },
    (args) =>
      wrap(async () => {
        const r = await openCanvas(ctx, args);
        watch();
        return r;
      }),
  );
  server.registerTool(
    "list_element_types",
    { description: listElementTypesDescription, inputSchema: listElementTypesShape },
    () => wrap(() => listTypes()),
  );
  server.registerTool(
    "read_canvas",
    { description: readCanvasDescription, inputSchema: readCanvasShape },
    (args) => wrap(() => readCanvasTool(ctx, args)),
  );
  server.registerTool(
    "manage_screens",
    { description: manageScreensDescription, inputSchema: manageScreensShape },
    (args) => wrap(() => manageScreens(ctx, args)),
  );
  server.registerTool(
    "manage_variants",
    { description: manageVariantsDescription, inputSchema: manageVariantsShape },
    (args) => wrap(() => manageVariants(ctx, args)),
  );
  server.registerTool(
    "manage_parts",
    { description: managePartsDescription, inputSchema: managePartsShape },
    (args) => wrap(() => manageParts(ctx, args)),
  );
  server.registerTool(
    "get_context",
    { description: getContextDescription, inputSchema: getContextShape },
    () => wrap(() => getContext(ctx)),
  );
  server.registerTool(
    "edit_elements",
    { description: editElementsDescription, inputSchema: editElementsShape },
    (args) => wrap(() => editElements(ctx, args)),
  );
  server.registerTool(
    "set_status",
    { description: setStatusDescription, inputSchema: setStatusShape },
    (args) => wrap(() => setStatus(ctx, args)),
  );
  server.registerTool(
    "write_wf",
    { description: writeWfDescription, inputSchema: writeWfShape },
    (args) => wrap(() => writeWf(ctx, args)),
  );
  server.registerTool(
    "wait_for_comments",
    { description: waitForCommentsDescription, inputSchema: waitForCommentsShape },
    (args, extra) => wrap(() => waitForComments(ctx, args, extra.signal)),
  );
  server.registerTool(
    "list_comments",
    { description: listCommentsDescription, inputSchema: listCommentsShape },
    (args) => wrap(() => listComments(ctx, args)),
  );
  server.registerTool(
    "reply_comment",
    { description: replyCommentDescription, inputSchema: replyCommentShape },
    (args) => wrap(() => replyComment(ctx, args)),
  );
  server.registerTool(
    "set_comment_status",
    { description: setCommentStatusDescription, inputSchema: setCommentStatusShape },
    (args) => wrap(() => setCommentStatusTool(ctx, args)),
  );
  server.registerTool(
    "suggest",
    { description: suggestDescription, inputSchema: suggestShape },
    (args) => wrap(() => suggest(ctx, args)),
  );
  server.registerTool(
    "list_suggestions",
    { description: listSuggestionsDescription, inputSchema: listSuggestionsShape },
    (args) => wrap(() => listSuggestions(ctx, args)),
  );
  return server;
}

/** `cw mcp`: MCP over stdio. Only MCP frames on stdout; logs go to stderr. */
export async function runStdio(opts: DocHostOptions = {}): Promise<void> {
  const ctx = createContext(opts);
  ctx.log = (line) => void process.stderr.write(`${line}\n`);
  const server = createMcpServer(ctx);
  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await ctx.host.close().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  await server.connect(new StdioServerTransport());
  process.stderr.write(`cw: mcp ready (session ${ctx.session})\n`);
}
