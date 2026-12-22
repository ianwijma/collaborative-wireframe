import type { Session } from "./sync";

/** Shapes of `/api/share` and `/api/net` (src/server/share.ts). */
export type ShareState = "off" | "starting" | "live" | "error";

export interface ShareStatus {
  state: ShareState;
  doc?: string;
  url?: string;
  expiresAt?: number;
  reason?: "not-installed" | "not-logged-in" | "not-allowed" | "failed";
  message?: string;
  link?: string;
  stopped?: "user" | "timeout" | "handover" | "error";
}

export interface NetAddress {
  kind: "local" | "lan" | "tailscale";
  label: string;
  url: string;
}

const api = (session: Session, path: string): string => `${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(session.token)}`;

async function call<T>(session: Session, path: string, method: "GET" | "POST", body?: unknown): Promise<T> {
  const r = await fetch(api(session, path), {
    method,
    cache: "no-store",
    referrerPolicy: "no-referrer",
    ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const json = (await r.json().catch(() => ({}))) as T & { ok?: boolean; error?: string };
  if (!r.ok) throw new Error(typeof json.error === "string" ? json.error : `request failed (${r.status})`);
  return json;
}

export const getShare = (s: Session) => call<ShareStatus>(s, "/api/share", "GET");
export const startShare = (s: Session) => call<ShareStatus>(s, "/api/share/start", "POST", { doc: s.docId });
export const stopShare = (s: Session) => call<ShareStatus>(s, "/api/share/stop", "POST", {});
export const getNet = (s: Session) => call<NetAddress[]>(s, `/api/net?doc=${encodeURIComponent(s.docId)}`, "GET");

/** "Expires in 41 min" (D59: a live countdown from 60 min, rounded up so it never shows 0 while the link works). */
export function expiryText(expiresAt: number, now: number): string {
  const ms = expiresAt - now;
  if (ms <= 0) return "Expires now";
  const min = Math.ceil(ms / 60_000);
  return min <= 1 ? "Expires in under 1 min" : `Expires in ${min} min`;
}

export interface Hint {
  title: string;
  text: string;
  link?: string;
}

/** The hint under an error (spec 2.2: a hint instead of the link). */
export function hintFor(s: ShareStatus): Hint {
  switch (s.reason) {
    case "not-installed":
      return { title: "Tailscale is not installed", text: "Install Tailscale and log in." };
    case "not-logged-in":
      return { title: "Tailscale is not logged in", text: "Run `tailscale up`." };
    case "not-allowed":
      return { title: "Funnel is off for your tailnet", text: "Turn on Funnel for this machine, then try again.", ...(s.link ? { link: s.link } : {}) };
    default:
      return { title: "The public link did not start", text: s.message ?? "Something went wrong." };
  }
}

export function stoppedText(s: ShareStatus): string | undefined {
  if (s.state !== "off") return undefined;
  if (s.stopped === "handover") return "The app moved to another chat window, so the link was stopped.";
  if (s.stopped === "timeout") return "The link ran out of time.";
  if (s.stopped === "error") return "Tailscale ended the link.";
  return undefined;
}
