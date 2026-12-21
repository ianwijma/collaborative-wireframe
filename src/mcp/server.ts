import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DocHost, type DocHostOptions } from "../server/host.js";
import type { ToolContext } from "./context.js";
import { editElements, editElementsDescription, editElementsShape } from "./tools/edit-elements.js";
import { getContext, getContextDescription, getContextShape } from "./tools/get-context.js";
import { listElementTypesDescription, listElementTypesShape, listTypes } from "./tools/list-types.js";
import { openCanvas, openCanvasDescription, openCanvasShape } from "./tools/open-canvas.js";
import { readCanvas, readCanvasDescription, readCanvasShape } from "./tools/read-canvas.js";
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

/** The MCP server with all tools (M1 + get_context), bound to `ctx`. */
export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: "cw", version: "0.1.0" });
  server.registerTool(
    "open_canvas",
    { description: openCanvasDescription, inputSchema: openCanvasShape },
    (args) => wrap(() => openCanvas(ctx, args)),
  );
  server.registerTool(
    "list_element_types",
    { description: listElementTypesDescription, inputSchema: listElementTypesShape },
    () => wrap(() => listTypes()),
  );
  server.registerTool(
    "read_canvas",
    { description: readCanvasDescription, inputSchema: readCanvasShape },
    (args) => wrap(() => readCanvas(ctx, args)),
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
