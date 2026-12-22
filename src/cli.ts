#!/usr/bin/env node
import { runStdio } from "./mcp/server.js";
import { resolvePort } from "./server/port.js";

const USAGE = "usage: cw mcp [--port <n>]\n  CW_PORT sets the port too, CW_NO_OPEN=1 stops the browser from opening\n";

function main(argv: string[]): void {
  const [cmd, ...rest] = argv;
  if (cmd !== "mcp") {
    process.stderr.write(USAGE);
    process.exit(cmd === undefined || cmd === "--help" || cmd === "-h" ? 0 : 2);
  }
  let portFlag: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--port") portFlag = rest[++i];
    else if (a.startsWith("--port=")) portFlag = a.slice("--port=".length);
    else {
      process.stderr.write(`cw: unknown argument ${a}\n${USAGE}`);
      process.exit(2);
    }
  }
  let port: number;
  try {
    port = resolvePort(portFlag);
  } catch (e) {
    process.stderr.write(`cw: ${String(e instanceof Error ? e.message : e)}\n`);
    process.exit(2);
  }
  const portExplicit = portFlag !== undefined || (process.env.CW_PORT !== undefined && process.env.CW_PORT !== "");
  runStdio({ port, portExplicit }).catch((e) => {
    process.stderr.write(`cw: ${String(e instanceof Error ? (e.stack ?? e.message) : e)}\n`);
    process.exit(1);
  });
}

main(process.argv.slice(2));
