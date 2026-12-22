import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SubscribeRequestSchema, UnsubscribeRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { DocHost, type DocHostOptions } from "../server/host.js";
import { CwNode, type NodeOptions } from "../server/role.js";
import type { ToolContext } from "./context.js";
import { LISTEN_PROMPT, SERVER_INSTRUCTIONS } from "./guidance.js";
import { COMMENTS_URI, TOOLS, ToolSession, type Notice, type TextResult } from "./session.js";

export { COMMENTS_URI, wrapResult } from "./session.js";

export function createContext(opts: DocHostOptions = {}): ToolContext {
  const session = randomBytes(3).toString("hex");
  const host = new DocHost({ session, ...opts });
  return { host, session, ...(opts.cameFromHandover ? { cameFromHandover: true } : {}) };
}

/** Where the tool calls of one MCP server go: the local tools, or (a follower) the host over `/rpc`. */
export interface ToolBackend {
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<TextResult>;
  /** text of the `cw://comments` resource */
  commentsJson(): Promise<string>;
  /** the MCP server sends the notices it gets to `fn` */
  setNotifier(fn: (n: Notice) => void): void;
  /** `clientInfo.name`, known after `initialize` */
  setClientName(name: string): void;
}

/** The backend of a process that owns the data: its own tools, its own session. */
function localBackend(ctx: ToolContext): ToolBackend {
  let notifier: ((n: Notice) => void) | undefined;
  const session = new ToolSession(ctx, (n) => notifier?.(n));
  return {
    call: (name, args, signal) => session.call(name, args, signal),
    commentsJson: () => Promise.resolve(session.commentsJson()),
    setNotifier: (fn) => {
      notifier = fn;
    },
    setClientName: (name) => {
      ctx.clientName = name;
    },
  };
}

/** The MCP server with all tools, bound to `ctx` (or to `backend`, for a process that may be a follower). */
export function createMcpServer(ctx: ToolContext, backend: ToolBackend = localBackend(ctx)): McpServer {
  const server = new McpServer(
    { name: "cw", version: "0.1.0" },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { resources: { subscribe: true, listChanged: true }, logging: {} } },
  );
  // M5 Terms: the LLM author is `llm:<clientInfo.name slug>`
  server.server.oninitialized = () => {
    const name = server.server.getClientVersion()?.name;
    if (name) {
      ctx.clientName = name;
      backend.setClientName(name);
    }
  };

  // D18: every comment event of a doc the LLM opened becomes a resource update and a log message
  backend.setNotifier((n) => {
    if (n.kind === "updated") server.server.sendResourceUpdated({ uri: COMMENTS_URI }).catch(() => undefined);
    else server.sendLoggingMessage({ level: "info", logger: "cw", data: n.message }).catch(() => undefined);
  });
  server.server.setRequestHandler(SubscribeRequestSchema, () => ({}));
  server.server.setRequestHandler(UnsubscribeRequestSchema, () => ({}));

  server.registerResource(
    "comments",
    COMMENTS_URI,
    { title: "Open comments", description: "Every comment thread on the open canvas that is not resolved", mimeType: "application/json" },
    async () => ({ contents: [{ uri: COMMENTS_URI, mimeType: "application/json", text: await backend.commentsJson() }] }),
  );
  server.registerPrompt(
    "listen",
    { title: "Listen for canvas comments", description: "Listen for canvas comments and work on them" },
    () => ({ messages: [{ role: "user", content: { type: "text", text: LISTEN_PROMPT } }] }),
  );

  for (const t of TOOLS) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.shape }, (async (args: Record<string, unknown>, extra: { signal: AbortSignal }) =>
      backend.call(t.name, args, extra.signal)) as never);
  }
  return server;
}

/** `cw mcp`: MCP over stdio. Only MCP frames on stdout; logs go to stderr. */
export async function runStdio(opts: NodeOptions = {}): Promise<void> {
  const node = new CwNode({ ...opts, log: (line) => void process.stderr.write(`${line}\n`) });
  await node.start();
  const server = createMcpServer(node.ctx, node.backend);
  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    // handover or stop: the Funnel stops, buffers are flushed, the store closes, the lock is released
    await node.shutdown().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("close", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGHUP", () => void shutdown()); // the terminal went away: same clean exit (the Funnel must stop)
  process.on("beforeExit", () => node.saveAll());
  await server.connect(new StdioServerTransport());
  process.stderr.write(`cw: mcp ready (session ${node.session}, ${node.role})\n`);
}
