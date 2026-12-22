#!/usr/bin/env node
// A stand-in for the `tailscale` binary: tests point CW_TAILSCALE at this file. It never touches a network.
// Behaviour comes from FAKE_TS_MODE:
//   ok (default)  status: Running; funnel: prints the public URL and stays alive until SIGTERM
//   logged-out    status: BackendState NeedsLogin
//   not-allowed   funnel: prints "Funnel is not enabled" with an enable link and exits 1
//   hang          funnel: stays alive and prints nothing (never ready)
//   exit          funnel: prints an error line and exits 1
//   slow-status   status never answers
// FAKE_TS_LOG=<file>: every call's argv is appended there (one JSON line); FAKE_TS_PIDFILE=<file>: funnel pid.
import { appendFileSync, writeFileSync } from "node:fs";

const mode = process.env.FAKE_TS_MODE ?? "ok";
const args = process.argv.slice(2);
const name = "cw-test.example.ts.net";

if (process.env.FAKE_TS_LOG) appendFileSync(process.env.FAKE_TS_LOG, `${JSON.stringify(args)}\n`);

if (args[0] === "status") {
  if (mode === "slow-status") setInterval(() => {}, 1000);
  else {
    const running = mode !== "logged-out";
    process.stdout.write(
      `${JSON.stringify({
        Version: "1.0-fake",
        BackendState: running ? "Running" : "NeedsLogin",
        Self: { DNSName: `${name}.`, HostName: "cw-test" },
      })}\n`,
    );
  }
} else if (args[0] === "funnel") {
  if (process.env.FAKE_TS_PIDFILE) writeFileSync(process.env.FAKE_TS_PIDFILE, String(process.pid));
  const target = args.find((a) => a.startsWith("http://")) ?? "http://127.0.0.1:0";
  if (mode === "not-allowed") {
    process.stdout.write(
      "Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=nFAKE123\n",
    );
    process.exit(1);
  } else if (mode === "exit") {
    process.stderr.write("fake: something went wrong\n");
    process.exit(1);
  } else if (mode === "hang") {
    setInterval(() => {}, 1000);
  } else {
    process.stdout.write(`\nAvailable on the internet:\n\nhttps://${name}/\n|-- / proxy ${target}\n\nPress Ctrl+C to exit.\n`);
    setInterval(() => {}, 1000);
  }
  process.on("SIGTERM", () => process.exit(0));
} else {
  process.stderr.write(`fake tailscale: unknown command ${args.join(" ")}\n`);
  process.exit(2);
}
