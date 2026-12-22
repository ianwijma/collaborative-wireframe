// Guard for `tailscale funnel` (plain .mjs: tests run it from src, the build copies it to dist/server).
//
//   node funnel-guard.mjs <command> [args...]
//
// Spawns the command (argv array, no shell), relays its stdout/stderr, and stops it (SIGTERM, SIGKILL after
// 3 s) when its stdin ends/closes (the parent died, even by SIGKILL), when the parent pid changes (polled
// every second), or when the guard itself gets SIGTERM/SIGHUP/SIGINT. Exits with the child.
//
// Why: a foreground `tailscale funnel` keeps publishing 127.0.0.1:<port> until it is stopped. If cw is
// killed without a chance to clean up, nothing must keep that port published for a later local process.
import { spawn } from "node:child_process";

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  process.stderr.write("funnel-guard: no command given\n");
  process.exit(2);
}

const parent = process.ppid;
let child;
try {
  child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true });
} catch (e) {
  process.stderr.write(`funnel-guard: ${String(e && e.message ? e.message : e)}\n`);
  process.exit(127);
}

child.stdout.pipe(process.stdout, { end: false });
child.stderr.pipe(process.stderr, { end: false });

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  try {
    child.kill("SIGTERM");
  } catch {
    // already gone
  }
  setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
    setTimeout(() => process.exit(1), 500);
  }, 3000);
}

child.on("error", (e) => {
  process.stderr.write(`funnel-guard: ${String(e && e.message ? e.message : e)}\n`);
  process.exit(127);
});
child.on("exit", (code, signal) => {
  // let the relayed output drain, then leave with the child's status
  setTimeout(() => process.exit(code ?? (signal ? 1 : 0)), 100);
});

process.stdin.on("end", stop);
process.stdin.on("close", stop);
process.stdin.on("error", stop);
process.stdin.resume();
for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(sig, stop);
setInterval(() => {
  if (process.ppid !== parent) stop();
}, 1000);
