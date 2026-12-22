import type { Server } from "node:http";

/** D60: fixed default port. */
export const DEFAULT_PORT = 7357;

/** `--port` flag wins over `CW_PORT`, which wins over the default. Throws on a bad value. */
export function resolvePort(flag?: string | number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = flag ?? env.CW_PORT;
  if (raw === undefined || raw === "") return DEFAULT_PORT;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`invalid port: ${String(raw)}`);
  return n;
}

function tryListen(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

/**
 * Listen on `preferred`, or on the next free port when it is taken (D60).
 * `preferred` 0 asks the OS for any free port. Returns the port actually used.
 */
export async function listenOnFreePort(
  server: Server,
  host: string,
  preferred: number,
  maxTries = 100,
  retryPreferredMs = 0,
): Promise<number> {
  // a handover successor waits for the old host to let go of its port (OQ-101) before it takes another one
  const until = Date.now() + retryPreferredMs;
  while (retryPreferredMs > 0 && preferred !== 0) {
    try {
      return await tryListen(server, host, preferred);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || Date.now() >= until) break;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  let port = preferred;
  for (let i = 0; i < maxTries; i++) {
    try {
      return await tryListen(server, host, port);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code !== "EADDRINUSE" && code !== "EACCES") || preferred === 0 || port >= 65535) throw e;
      port++;
    }
  }
  throw new Error(`no free port found from ${preferred}`);
}
