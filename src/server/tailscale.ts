import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Thin wrapper around the `tailscale` CLI (spec 2.2, D56, D61). The binary is `CW_TAILSCALE` or `tailscale`.
 * Everything is spawned with an argv array, never through a shell. Tests point `CW_TAILSCALE` at
 * `tests/fixtures/fake-tailscale.mjs`; nothing here may change the Tailscale or network configuration
 * except the foreground `funnel` child, which removes its own config when it is killed.
 */

export type TsFailure = "not-installed" | "not-logged-in" | "not-allowed" | "failed";

export type Preflight = { ok: true; dnsName: string } | { ok: false; reason: TsFailure; message: string };

export function tailscaleBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.CW_TAILSCALE && env.CW_TAILSCALE !== "" ? env.CW_TAILSCALE : "tailscale";
}

/** A `.mjs` / `.js` fixture is run with this node; anything else is executed as a binary. */
function command(bin: string, args: string[]): { cmd: string; args: string[] } {
  return /\.(mjs|cjs|js)$/.test(bin) ? { cmd: process.execPath, args: [bin, ...args] } : { cmd: bin, args };
}

export function spawnTailscale(args: string[], env: NodeJS.ProcessEnv = process.env): ChildProcess {
  const c = command(tailscaleBin(env), args);
  return spawn(c.cmd, c.args, { stdio: ["ignore", "pipe", "pipe"], env, shell: false, windowsHide: true });
}

/** The guard script: `src/server/funnel-guard.mjs` in tests, copied next to the compiled files by the build. */
export function funnelGuardPath(): string {
  return fileURLToPath(new URL("./funnel-guard.mjs", import.meta.url));
}

/**
 * The foreground funnel, run through the guard: it stops tailscale when this process dies (even by SIGKILL),
 * so a killed cw never leaves 127.0.0.1:<port> published. stdin stays an open pipe: its end is the signal.
 */
export function spawnFunnel(args: string[], env: NodeJS.ProcessEnv = process.env): ChildProcess {
  const c = command(tailscaleBin(env), args);
  const child = spawn(process.execPath, [funnelGuardPath(), c.cmd, ...c.args], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    shell: false,
    windowsHide: true,
  });
  child.stdin?.on("error", () => undefined);
  return child;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, "");
}

/** `tailscale status --json` -> host name, or why there is none. Ends by `timeoutMs` (default 10 s). */
export function preflight(timeoutMs = 10_000, env: NodeJS.ProcessEnv = process.env): Promise<Preflight> {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let done = false;
    let child: ChildProcess | undefined;
    const timer = setTimeout(() => finish({ ok: false, reason: "failed", message: "tailscale status did not answer" }), timeoutMs);
    timer.unref();
    const finish = (r: Preflight): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child?.kill("SIGKILL");
      resolve(r);
    };
    try {
      child = spawnTailscale(["status", "--json"], env);
    } catch (e) {
      return finish(spawnFailure(e));
    }
    child.stdout?.on("data", (d: Buffer) => {
      if (out.length < 1_000_000) out += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (err.length < 10_000) err += d.toString("utf8");
    });
    child.on("error", (e) => finish(spawnFailure(e)));
    child.on("close", () => finish(parseStatus(out, err)));
  });
}

function spawnFailure(e: unknown): Preflight {
  const code = (e as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "EACCES") {
    return { ok: false, reason: "not-installed", message: "Tailscale is not installed. Install Tailscale and log in." };
  }
  return { ok: false, reason: "failed", message: `could not run tailscale: ${String((e as Error).message ?? e)}` };
}

/** Parses the `status --json` text. Newer and older Tailscale versions differ in the fields, so be forgiving. */
export function parseStatus(out: string, err = ""): Preflight {
  let json: { BackendState?: unknown; Self?: { DNSName?: unknown } } | undefined;
  try {
    const v: unknown = JSON.parse(out);
    if (typeof v === "object" && v !== null) json = v as typeof json;
  } catch {
    // not JSON: handled below
  }
  if (!json) {
    const line = lastLine(`${err}\n${out}`);
    // an older client prints a plain sentence when it is stopped or logged out
    if (/logged out|needs login|stopped|not running|Tailscale is stopped/i.test(`${err} ${out}`)) {
      return { ok: false, reason: "not-logged-in", message: "Tailscale is not logged in. Run `tailscale up`." };
    }
    return { ok: false, reason: "failed", message: line || "tailscale status gave no usable answer" };
  }
  if (json.BackendState !== "Running") {
    return { ok: false, reason: "not-logged-in", message: "Tailscale is not logged in. Run `tailscale up`." };
  }
  const raw = typeof json.Self?.DNSName === "string" ? json.Self.DNSName : "";
  const dnsName = raw.replace(/\.$/, "").toLowerCase();
  if (!dnsName.endsWith(".ts.net")) {
    return {
      ok: false,
      reason: "failed",
      message: "Tailscale has no HTTPS name for this machine. Enable MagicDNS and HTTPS certificates for the tailnet.",
    };
  }
  return { ok: true, dnsName };
}

export function lastLine(s: string): string {
  const lines = stripAnsi(s)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? "";
}

const PUBLIC_URL = /https:\/\/[^\s/]+\.ts\.net/i;
const NOT_ALLOWED = /not enabled|isn't enabled|is disabled|not allowed|not permitted|doesn't have permission|does not have permission|not available/i;

export type FunnelLine =
  | { kind: "ready"; host: string }
  | { kind: "not-allowed"; link?: string }
  | { kind: "none" };

/**
 * Looks at everything the foreground `tailscale funnel` printed so far. "Funnel is not enabled" wins over a
 * URL (the enable link is on login.tailscale.com, never `.ts.net`, but a line may still mention both).
 */
export function readFunnelOutput(text: string): FunnelLine {
  const clean = stripAnsi(text);
  if (NOT_ALLOWED.test(clean) && !/Available on the (internet|tailnet)/i.test(clean)) {
    const link = /https:\/\/[^\s]+/.exec(clean.replace(PUBLIC_URL, ""))?.[0];
    return link ? { kind: "not-allowed", link } : { kind: "not-allowed" };
  }
  const m = PUBLIC_URL.exec(clean);
  if (m) return { kind: "ready", host: m[0].slice("https://".length).toLowerCase() };
  return { kind: "none" };
}
