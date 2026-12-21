import { useEffect, useMemo, useRef, useState } from "react";
import type { Awareness } from "y-protocols/awareness";
import type { AwarenessState, HumanUser, LlmUser } from "../../src/model/presence";
import type { Profile } from "./identity";

export interface Peer {
  clientId: number;
  user: HumanUser | LlmUser;
  screen: string;
  variant: string;
  selection: string[];
  cursor: { x: number; y: number } | null;
  dragging: string | null;
  /** LLM only: ms epoch of its last tool call */
  activeAt: number | undefined;
  /** LLM only: set by its `set_status` tool (D72) */
  working?: boolean | undefined;
  /** LLM only: the `note` of `set_status`, while working */
  note?: string | undefined;
  /** LLM only: a `wait_for_comments` call is pending (D18); read defensively */
  listening?: boolean | undefined;
  /** when `cursor` last changed (ms), for the 10 s hide rule */
  cursorAt: number;
  /** LOCAL time (ms) at which the current `activeAt` value arrived (server and local clocks may differ) */
  activeSeenAt?: number | undefined;
}

export const CURSOR_HIDE_MS = 10_000;
export const LLM_ACTIVE_MS = 10_000;

/** Other clients' states (own clientID ignored). Peers without a `user` are skipped. */
export function usePeers(awareness: Awareness | undefined): Peer[] {
  const [peers, setPeers] = useState<Peer[]>([]);
  const cursors = useRef(new Map<number, { x: number; y: number } | null>());
  const cursorAt = useRef(new Map<number, number>());
  const activeSeen = useRef(new Map<number, { activeAt: number; seenAt: number }>());

  useEffect(() => {
    if (!awareness) return;
    const read = () => {
      const out: Peer[] = [];
      const alive = new Set<number>();
      awareness.getStates().forEach((raw, clientId) => {
        if (clientId === awareness.clientID) return;
        const s = raw as Partial<AwarenessState>;
        if (!s.user) return;
        alive.add(clientId);
        const cursor = s.cursor ?? null;
        const prev = cursors.current.get(clientId);
        if (!cursorAt.current.has(clientId) || prev?.x !== cursor?.x || prev?.y !== cursor?.y) {
          cursors.current.set(clientId, cursor);
          cursorAt.current.set(clientId, Date.now());
        }
        const activeAt = "activeAt" in s ? (s as { activeAt?: number }).activeAt : undefined;
        let activeSeenAt: number | undefined;
        if (typeof activeAt === "number") {
          const seen = activeSeen.current.get(clientId);
          if (!seen || seen.activeAt !== activeAt) activeSeen.current.set(clientId, { activeAt, seenAt: Date.now() });
          activeSeenAt = activeSeen.current.get(clientId)!.seenAt;
        }
        out.push({
          clientId,
          user: s.user,
          screen: s.screen ?? "",
          variant: s.variant ?? "",
          selection: Array.isArray(s.selection) ? s.selection : [],
          cursor,
          dragging: s.dragging ?? null,
          activeAt,
          working: "working" in s ? (s as { working?: boolean }).working === true : undefined,
          note: typeof (s as { note?: unknown }).note === "string" ? (s as { note: string }).note : undefined,
          listening: (s as { listening?: unknown }).listening === true,
          cursorAt: cursorAt.current.get(clientId) ?? 0,
          activeSeenAt,
        });
      });
      for (const id of [...cursors.current.keys()]) {
        if (!alive.has(id)) {
          cursors.current.delete(id);
          cursorAt.current.delete(id);
          activeSeen.current.delete(id);
        }
      }
      setPeers(out);
    };
    read();
    awareness.on("change", read);
    return () => awareness.off("change", read);
  }, [awareness]);

  return peers;
}

export interface Presence {
  setView(screen: string, variant: string): void;
  setSelection(ids: string[]): void;
  /** throttled to one update per 50 ms */
  setCursor(p: { x: number; y: number } | null): void;
  setDragging(id: string | null): void;
}

/** Sets this tab's awareness fields (spec 5) once the person has a profile. */
export function usePresence(awareness: Awareness | undefined, profile: Profile | undefined): Presence {
  useEffect(() => {
    if (!awareness || !profile) return;
    const user: HumanUser = { id: profile.id, name: profile.name, color: profile.color, kind: "human" };
    const cur = awareness.getLocalState() ?? {};
    awareness.setLocalState({ screen: "", variant: "", selection: [], cursor: null, dragging: null, ...cur, user });
  }, [awareness, profile?.id, profile?.name, profile?.color]);

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const last = useRef(0);
  const pending = useRef<{ x: number; y: number } | null>(null);

  return useMemo<Presence>(() => {
    const field = (k: string, v: unknown) => {
      if (awareness && profile) awareness.setLocalStateField(k, v);
    };
    const sendCursor = () => {
      timer.current = undefined;
      last.current = Date.now();
      field("cursor", pending.current);
    };
    return {
      setView(screen, variant) {
        field("screen", screen);
        field("variant", variant);
      },
      setSelection: (ids) => field("selection", ids),
      setDragging: (id) => field("dragging", id),
      setCursor(p) {
        pending.current = p;
        if (timer.current) return;
        const wait = Math.max(0, 50 - (Date.now() - last.current));
        if (p === null || wait === 0) sendCursor();
        else timer.current = setTimeout(sendCursor, wait);
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [awareness, profile?.id]);
}

/** Re-renders every `ms` (for time-based hiding). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

/** The note of the working LLM (tooltip of its chip); undefined when it is idle, stopped or left none. */
export function llmNote(peers: readonly Peer[], now: number): string | undefined {
  if (llmStatus(peers, now) !== "working") return undefined;
  return peers.find((p) => p.user.kind === "llm")?.note || undefined;
}

/** "working" when the LLM state has `working: true` and its `activeAt` changed under 10 s ago (D72); undefined when no LLM state. */
export function llmStatus(peers: readonly Peer[], now: number): "working" | "idle" | undefined {
  const llm = peers.find((p) => p.user.kind === "llm");
  if (!llm) return undefined;
  const fresh = llm.activeSeenAt !== undefined && now - llm.activeSeenAt < LLM_ACTIVE_MS;
  return llm.working === true && fresh ? "working" : "idle";
}
