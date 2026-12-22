import { useCallback, useEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import type { Session } from "./sync";

// ---- API shapes (docs/plan-m5.md, section 2: HTTP API) ----

export interface EntryAuthor {
  id: string;
  name: string;
  kind: "human" | "llm";
}

export interface HistoryEntry {
  entry: number;
  author: EntryAuthor;
  /** epoch ms (seconds are accepted too) */
  at: number;
  screen: string | null;
  variant: string | null;
  summary: string;
  kind: string;
  /** false: too old to preview or restore */
  undoable: boolean;
}

export interface HistoryCheckpoint {
  id: string | number;
  name: string;
  kind: "manual" | "auto" | "pre_llm_edit" | string;
  at_seq: number;
  created_at: number;
}

export interface UndoState {
  canUndo: boolean;
  canRedo: boolean;
  llmCount: number;
  canUndoLlm: boolean;
}

export interface MirrorChange {
  screen: string;
  variant: string;
  part?: string;
  path: string;
}

export interface History {
  entries: HistoryEntry[];
  checkpoints: HistoryCheckpoint[];
  undo: UndoState;
  mirrorChanged: MirrorChange[];
  warning?: string;
}

export interface PreviewData {
  wf: string;
  style?: string;
  canvas?: unknown;
  exists: boolean;
}

export interface ActionResult {
  ok: boolean;
  entry?: number;
  summary?: string;
  skipped?: number;
  changed?: number;
  diagnostics?: unknown;
  error?: string;
  /** mirror import: the file cannot be merged (its base is gone); the whole file replaces the screen only with `force` */
  needsConfirm?: boolean;
  merged?: { applied: number; skipped: Array<{ id: string; reason: string }> };
}

export const NO_UNDO: UndoState = { canUndo: false, canRedo: false, llmCount: 0, canUndoLlm: false };

export type PreviewTarget = { entry: number } | { checkpoint: string | number };
export type ExportFormat = "svg" | "png" | "wf";

// ---- API calls ----

export function apiUrl(session: Session, path: string, params: Record<string, string | number | undefined> = {}): string {
  const q = new URLSearchParams({ token: session.token });
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  return `/api/docs/${encodeURIComponent(session.docId)}/${path}?${q.toString()}`;
}

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}

export async function fetchHistory(session: Session, user: string): Promise<History> {
  const h = await getJson<Partial<History>>(apiUrl(session, "history", { user }));
  return {
    entries: h.entries ?? [],
    checkpoints: h.checkpoints ?? [],
    undo: h.undo ?? NO_UNDO,
    mirrorChanged: h.mirrorChanged ?? [],
    ...(h.warning ? { warning: h.warning } : {}),
  };
}

export const postUndo = (s: Session, user: string, target: "self" | "llm") =>
  postJson<ActionResult>(apiUrl(s, "undo"), { user, target });

export const postRedo = (s: Session, user: string) => postJson<ActionResult>(apiUrl(s, "redo"), { user });

export const postCheckpoint = (s: Session, user: string, name?: string) =>
  postJson<{ id: string | number }>(apiUrl(s, "checkpoint"), { user, ...(name ? { name } : {}) });

export function fetchPreview(s: Session, target: PreviewTarget, screen: string, variant: string): Promise<PreviewData> {
  const which = "entry" in target ? { entry: target.entry } : { checkpoint: target.checkpoint };
  return getJson<PreviewData>(apiUrl(s, "preview", { ...which, screen, variant }));
}

export const postRestore = (s: Session, user: string, target: PreviewTarget, screen: string, variant: string) =>
  postJson<ActionResult>(apiUrl(s, "restore"), { user, ...target, screen, variant });

export const postMirror = (s: Session, user: string, path: string, action: "import" | "ignore", force = false) =>
  postJson<ActionResult>(apiUrl(s, "mirror"), { user, path, action, ...(force ? { force: true } : {}) });

export const exportUrl = (s: Session, format: ExportFormat, screen: string, variant: string) =>
  apiUrl(s, "export", { format, screen, variant });

// ---- live history ----

const REFETCH_DEBOUNCE_MS = 300;
const POLL_MS = 5000;

/** The history of the doc: fetched at start, 300 ms after doc updates, and every 5 s while the tab is visible. */
export function useHistory(
  session: Session | undefined,
  ydoc: Y.Doc | undefined,
  userId: string | undefined,
): { history: History | undefined; error: boolean; refresh: () => void } {
  const [history, setHistory] = useState<History>();
  const [error, setError] = useState(false);
  const ticket = useRef(0);
  const run = useRef<() => void>(() => {});

  useEffect(() => {
    if (!session || !userId) return;
    let alive = true;
    const load = () => {
      const mine = ++ticket.current;
      fetchHistory(session, userId).then(
        (h) => {
          if (alive && mine === ticket.current) {
            setHistory(h);
            setError(false);
          }
        },
        () => alive && mine === ticket.current && setError(true),
      );
    };
    run.current = load;
    load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onUpdate = () => {
      clearTimeout(timer);
      timer = setTimeout(load, REFETCH_DEBOUNCE_MS);
    };
    ydoc?.on("update", onUpdate);
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearTimeout(timer);
      clearInterval(poll);
      ydoc?.off("update", onUpdate);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [session?.docId, session?.token, ydoc, userId]);

  const refresh = useCallback(() => run.current(), []);
  return { history, error, refresh };
}

// ---- pure helpers ----

const toMs = (t: number) => (t < 1e11 ? t * 1000 : t);

/** "just now", "2 min ago", "3 h ago", "4 d ago". */
export function relativeTime(at: number, now: number): string {
  const s = Math.floor((now - toMs(at)) / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.floor(h / 24)} d ago`;
}

export type FilterId = "all" | "llm" | `human:${string}`;

export interface FilterOption {
  id: FilterId;
  label: string;
}

/** All, one per human author (first seen newest first), then Claude. */
export function filterOptions(entries: readonly HistoryEntry[]): FilterOption[] {
  const out: FilterOption[] = [{ id: "all", label: "All" }];
  const seen = new Set<string>();
  for (const e of entries) {
    if (e.author.kind !== "human" || seen.has(e.author.id)) continue;
    seen.add(e.author.id);
    out.push({ id: `human:${e.author.id.replace(/^human:/, "")}`, label: e.author.name });
  }
  out.push({ id: "llm", label: "Claude" });
  return out;
}

export function matchesFilter(e: HistoryEntry, f: FilterId): boolean {
  if (f === "all") return true;
  if (f === "llm") return e.author.kind === "llm";
  return e.author.kind === "human" && e.author.id.replace(/^human:/, "") === f.slice("human:".length);
}

export interface TimelineRow {
  key: string;
  dot: "llm" | "human" | "checkpoint";
  summary: string;
  sub: string;
  at: number;
  target: PreviewTarget;
  /** false: "too old to preview", not clickable */
  previewable: boolean;
}

/** Entries (filtered) and manual checkpoints (only under All; auto ones are hidden, OQ-74), newest first. */
export function timelineRows(h: Pick<History, "entries" | "checkpoints">, filter: FilterId, now: number): TimelineRow[] {
  const rows: TimelineRow[] = h.entries
    .filter((e) => matchesFilter(e, filter))
    .map((e) => ({
      key: `e${e.entry}`,
      dot: e.author.kind === "llm" ? ("llm" as const) : ("human" as const),
      summary: e.summary,
      sub: `${e.author.name} - ${relativeTime(e.at, now)}`,
      at: toMs(e.at),
      target: { entry: e.entry },
      previewable: e.undoable,
    }));
  if (filter === "all") {
    for (const c of h.checkpoints) {
      if (c.kind !== "manual") continue;
      rows.push({
        key: `c${c.id}`,
        dot: "checkpoint",
        summary: c.name,
        sub: c.name === "Start" ? "Checkpoint" : `Checkpoint - ${relativeTime(c.created_at, now)}`,
        at: toMs(c.created_at),
        target: { checkpoint: c.id },
        previewable: true,
      });
    }
  }
  // stable: equal times keep entries before checkpoints
  return rows.map((r, i) => ({ r, i })).sort((a, b) => b.r.at - a.r.at || a.i - b.i).map((x) => x.r);
}

export const sameTarget = (a: PreviewTarget | null, b: PreviewTarget | null): boolean =>
  !!a && !!b && JSON.stringify(a) === JSON.stringify(b);

/** File name of a mirror path for the banner. */
export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export const EXPORT_FORMATS: readonly { id: ExportFormat; label: string }[] = [
  { id: "svg", label: "SVG" },
  { id: "png", label: "PNG" },
  { id: "wf", label: ".wf" },
];

/** Ctrl/Cmd+Z = undo, Ctrl/Cmd+Shift+Z and Ctrl+Y = redo; undefined for any other key. */
export function shortcutOf(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">): "undo" | "redo" | undefined {
  if (e.altKey || !(e.ctrlKey || e.metaKey)) return undefined;
  const k = e.key.toLowerCase();
  if (k === "z") return e.shiftKey ? "redo" : "undo";
  if (k === "y" && e.ctrlKey && !e.shiftKey) return "redo";
  return undefined;
}
