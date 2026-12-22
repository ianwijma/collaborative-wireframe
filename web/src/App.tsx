import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  addReply,
  applySuggestion,
  createComment,
  dismissSuggestion,
  idsInRegion,
  isOrphaned,
  pinNumbers,
  setCommentStatus,
  type CommentStatus,
  type RegionRect,
} from "../../src/model/comments";
import { PART_TYPE } from "../../src/catalog/catalog";
import { addScreen } from "../../src/model/doc";
import { createVariant, deleteScreen, duplicateScreen, renameScreen, reorderScreen } from "../../src/model/structure";
import { Board } from "./Board";
import { artMargin, Canvas } from "./Canvas";
import { MenuButton, type MenuItemId } from "./Menu";
import { Pane } from "./Pane";
import { OpenOnPhoneCard, ShareCard } from "./ShareCard";
import { PartsPanel } from "./Parts";
import { Switcher } from "./Switcher";
import { VariantTabs } from "./VariantTabs";
import { Variants } from "./Variants";
import { WfDrawer } from "./WfDrawer";
import { containerExists } from "./structure";
import { authorOf, cardSuggestions, commentAt, notListening, threadsFor, useCommentData } from "./comments";
import { CommentForm, CommentLayer, GhostLayer, popoverStyle } from "./Comments";
import { ElementPicker } from "./ElementPicker";
import { ghostView } from "./ghost";
import { SuggestionCard, ThreadsPanel, type SuggestionActions } from "./Threads";
import type { EditActions } from "./EditControls";
import { fitScale } from "./fit";
import { boardOriginFor, clampZoom, elementRect, midpoint, scrollToOrigin, stepZoom, toCanvas, visibleCentre, type Point } from "./geometry";
import { useIsPhone, useSize } from "./hooks";
import * as M from "./model";
import { LayerList } from "./Layers";
import { NamePrompt } from "./NamePrompt";
import {
  NO_UNDO,
  fetchPreview,
  postCheckpoint,
  postMirror,
  postRedo,
  postRestore,
  postUndo,
  shortcutOf,
  useHistory,
  type PreviewData,
  type PreviewTarget,
} from "./history";
import { readProfile, type Profile } from "./identity";
import { ExportSheet, MirrorBanner, PreviewPane, TimelineBody } from "./Timeline";
import { useNow, usePeers, usePresence, type Peer } from "./presence";
import { PropertyBar } from "./PropertyBar";
import { renderView, useRendered } from "./render";
import { EditSheet, ElementsSheet } from "./Sheets";
import { readSession, useSync } from "./sync";
import { TopBar } from "./TopBar";

const PAD = 8;

const Icon = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d={d} />
  </svg>
);
const ICON_ELEMENTS = "M12 5v14M5 12h14";
const ICON_COMMENT = "M4 20l1-4a8 8 0 1 1 3 3z";
const ICON_THREADS = "M4 6h16v12H4zM4 7l8 6 8-6";

function typing(t: EventTarget | null): boolean {
  return t instanceof HTMLElement && t.closest("input, textarea, select, [contenteditable]") !== null;
}

/** D18: slim amber bar when Claude is not listening but a comment waits for it. */
function ListeningBanner({ peers, comments }: { peers: Peer[]; comments: Parameters<typeof notListening>[1] }) {
  const now = useNow(1000);
  if (!notListening(peers, comments, now)) return null;
  return (
    <div className="banner" role="status">
      Claude isn&apos;t listening. Say &quot;check comments&quot; in your chat.
    </div>
  );
}

export function App() {
  const [session] = useState(() => readSession());
  const [profile, setProfile] = useState<Profile | undefined>(() => readProfile());
  const { ydoc, awareness, status } = useSync(session);
  const [want, setWant] = useState<M.ViewWant | null>(null);
  const view = M.useView(ydoc, want);
  const mode: M.ViewMode = want?.mode ?? "edit";
  /** where `Back` goes after "Edit part" */
  const [partFrom, setPartFrom] = useState<{ screen: string; variant: string } | null>(null);
  const [side, setSide] = useState<"parts" | "wf" | "timeline" | null>(null);
  const rendered = useRendered(view);
  const peers = usePeers(awareness);
  const presence = usePresence(awareness, profile);
  const phone = useIsPhone();
  const [areaRef, area] = useSize<HTMLElement>();
  const boardRef = useRef<HTMLDivElement>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [zoomMode, setZoomMode] = useState<"fit" | number>("fit");
  const [panelOpen, setPanelOpen] = useState(true);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);

  // comments (M3)
  const data = useCommentData(ydoc);
  const now30 = useNow(30_000);
  const [commentMode, setCommentMode] = useState(false);
  const [draft, setDraft] = useState<RegionRect | null>(null);
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const [ghostId, setGhostId] = useState<string | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const seenPending = useRef(new Set<string>());

  // history (M5): undo state, timeline, preview, export, mirror banner
  const { history, error: historyError, refresh } = useHistory(session, ydoc, profile?.id);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [preview, setPreview] = useState<{ target: PreviewTarget; summary: string } | null>(null);
  const [previewData, setPreviewData] = useState<{ key: string; data?: PreviewData; error?: boolean } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [shareCard, setShareCard] = useState<"share" | "phone" | null>(null);
  const previewKey = preview && view ? `${JSON.stringify(preview.target)}|${view.screenId}/${view.variantId}` : null;
  const previewFor = previewData && previewData.key === previewKey ? previewData : undefined;
  const timelineOpen = side === "timeline";

  const [mirrorConfirm, setMirrorConfirm] = useState<{ path: string; message: string } | null>(null);
  const runHistory = (fn: (s: NonNullable<typeof session>, user: string) => Promise<unknown>) => {
    if (!session || !profile || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    fn(session, profile.id)
      .catch(() => {
        // the history refresh below shows what really happened
      })
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
        refresh();
      });
  };
  const doUndo = (t: "self" | "llm") => runHistory((s, u) => postUndo(s, u, t));
  const doRedo = () => runHistory((s, u) => postRedo(s, u));
  const doCheckpoint = () => runHistory((s, u) => postCheckpoint(s, u));
  const doRestore = () => {
    if (!preview || !view) return;
    const { target } = preview;
    const { screenId, variantId } = view;
    runHistory((s, u) => postRestore(s, u, target, screenId, variantId));
    setPreview(null);
  };
  const doMirror = (path: string, action: "import" | "ignore", force = false) =>
    runHistory(async (s, u) => {
      const r = await postMirror(s, u, path, action, force);
      setMirrorConfirm(r.needsConfirm ? { path, message: r.error ?? "The file cannot be merged." } : null);
      return r;
    });

  useEffect(() => {
    if (!session || !preview || !view || !previewKey) return;
    let alive = true;
    fetchPreview(session, preview.target, view.screenId, view.variantId).then(
      (data) => alive && setPreviewData({ key: previewKey, data }),
      () => alive && setPreviewData({ key: previewKey, error: true }),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.docId, session?.token, previewKey]);
  // the preview belongs to the timeline panel
  useEffect(() => {
    if (!timelineOpen) setPreview(null);
  }, [timelineOpen]);
  // Esc leaves the preview first
  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !typing(e.target)) setPreview(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preview]);

  const undoRef = useRef({ undo: () => {}, redo: () => {} });
  undoRef.current = { undo: () => doUndo("self"), redo: doRedo };

  // IW draws the canvas inside a margin; fit the whole art so the margin is never clipped
  const art = rendered.kind === "ok" ? rendered : undefined;
  const margin = art && view ? artMargin(art, view.size) : { x: 0, y: 0 };
  const fit = view ? fitScale(area, art ? { w: art.width, h: art.height } : view.size, PAD) : 0;
  const zoom = zoomMode === "fit" ? fit : zoomMode;

  // zoom and pan (D30): pan is the scroll offset of the canvas area. A zoom change keeps canvas point `anchor` under
  // client point `at` (finger midpoint for a pinch, viewport centre for the buttons); applied after the new size is laid out.
  const anchorRef = useRef<{ anchor: Point; at: Point } | null>(null);
  const [anchorTick, setAnchorTick] = useState(0);
  const zoomAt = (next: number, anchor: Point, at: Point) => {
    anchorRef.current = { anchor, at };
    setZoomMode(clampZoom(next));
    setAnchorTick((n) => n + 1);
  };
  const onPinch = (t: { zoom: number; anchor: Point; at: Point }) => zoomAt(t.zoom, t.anchor, t.at);
  const zoomStep = (dir: 1 | -1) => {
    const a = areaRef.current?.getBoundingClientRect();
    const b = boardRef.current?.getBoundingClientRect();
    if (!a || !b || zoom <= 0) return;
    const at = midpoint({ x: a.left, y: a.top }, { x: a.right, y: a.bottom });
    zoomAt(stepZoom(zoom, dir), toCanvas(at, b, zoom), at);
  };
  const fitView = () => {
    anchorRef.current = null;
    setZoomMode("fit");
    const s = areaRef.current;
    if (s) {
      s.scrollLeft = 0;
      s.scrollTop = 0;
    }
  };
  useLayoutEffect(() => {
    const t = anchorRef.current;
    const scroller = areaRef.current;
    const board = boardRef.current;
    anchorRef.current = null;
    if (!t || !scroller || !board) return;
    const r = board.getBoundingClientRect();
    const next = scrollToOrigin({ x: scroller.scrollLeft, y: scroller.scrollTop }, r, boardOriginFor(t.anchor, t.at, zoom));
    scroller.scrollLeft = next.x;
    scroller.scrollTop = next.y;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchorTick]);

  const selected = view?.elements.find((e) => e.id === selectedId);

  // selection: clear when someone else deletes the element
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!view || !selectedId) return;
    if (selected) seen.current = selectedId;
    else if (seen.current === selectedId) setSelectedId(null);
  }, [view, selectedId, selected]);

  // the view moved (a switch, or the shown variant/screen/part was deleted and the view fell back): the selection,
  // ghost and draft belong to the old container, an action must not hit the same id on another one
  const viewKey = view ? `${view.screenId}/${view.variantId}` : null;
  const lastViewKey = useRef<string | null>(null);
  useEffect(() => {
    if (lastViewKey.current !== null && viewKey !== lastViewKey.current) {
      setSelectedId(null);
      setGhostId(null);
      setDraft(null);
    }
    lastViewKey.current = viewKey;
  }, [viewKey]);

  // awareness: what is shown and selected
  useEffect(() => {
    if (view) presence.setView(view.screenId, view.variantId);
  }, [presence, profile?.id, view?.screenId, view?.variantId]);
  useEffect(() => {
    presence.setSelection(selectedId ? [selectedId] : []);
  }, [presence, profile?.id, selectedId]);

  const target = useMemo<M.Target | undefined>(
    () =>
      ydoc && view && profile
        ? { doc: ydoc, userId: profile.id, screenId: view.screenId, variantId: view.variantId }
        : undefined,
    [ydoc, view?.screenId, view?.variantId, profile?.id],
  );

  // ---- screens, variants, parts (M4) ----
  const go = (w: M.ViewWant | null) => {
    setWant(w);
    setSelectedId(null);
  };
  const openPart = (partId: string) => {
    if (view && !view.partId) setPartFrom({ screen: view.screenId, variant: view.variantId });
    go(M.partWant(partId));
    setSide(null);
  };
  const backFromPart = () => go(partFrom ? M.wantOf(partFrom.screen, partFrom.variant) : null);
  const setMode = (m: M.ViewMode) => {
    if (!view) return;
    if (m === "variants" && view.partId) {
      // variants belong to a screen: leave the part for the screen it was opened from
      go(partFrom ? M.wantOf(partFrom.screen, partFrom.variant, m) : null);
      return;
    }
    setWant({ screen: view.screenId, variant: view.variantId, mode: m });
  };
  const curScreen = view && !view.partId ? view.screens.find((s) => s.id === view.screenId) : undefined;
  const partInst = selected?.type === PART_TYPE ? selected : undefined;
  const partInstName = partInst ? view?.parts.find((p) => p.id === partInst.props.partId)?.name : undefined;
  const partInstId = typeof partInst?.props.partId === "string" ? partInst.props.partId : undefined;

  const actions: EditActions | undefined =
    target && selected
      ? {
          setLabel: (id, s) => M.setLabel(target, id, s),
          setSize: (n) => M.setSize(target, selected.id, n),
          setFlags: (f) => M.setFlags(target, selected.id, f),
          duplicate: () => {
            if (selected.type === PART_TYPE) return;
            const id = M.duplicate(target, selected.id);
            if (id) setSelectedId(id);
          },
          layer: (dir) => M.layerStep(target, selected.id, dir),
          remove: () => {
            M.remove(target, selected.id);
            setSelectedId(null);
          },
          ...(partInst && partInstId !== undefined
            ? { part: { name: partInstName ?? "Missing part", open: () => openPart(partInstId) } }
            : {}),
        }
      : undefined;

  // ---- comments: derived data and writes ----
  const threads = view ? threadsFor(data.comments, view.screenId, view.variantId) : [];
  const pins = useMemo(() => pinNumbers(data.comments), [data.comments]);
  const elementIds = new Set(view?.elements.map((e) => e.id));
  const orphaned = new Set(threads.filter((c) => isOrphaned(c, elementIds)).map((c) => c.id));
  const shownThreads = threads.filter((c) => c.status !== "resolved" || showResolved || c.id === threadId);
  const origin = profile ? `human:${profile.id}` : "human";
  const me = profile ? authorOf(profile) : undefined;
  // D87: comments of a deleted screen or part were resolved by the delete; the thread list keeps them, read-only
  const goneThreads = view ? data.comments.filter((c) => !containerExists(view.screens, view.parts, c.screen, c.variant)) : [];
  const gone = new Map(goneThreads.map((c) => [c.id, c.screen.startsWith("@part:") ? "Part deleted" : "Screen deleted"]));

  /** a structure change from the switcher; it can fail when someone else changed the structure first */
  const structureRun = (fn: () => void) => {
    try {
      fn();
    } catch {
      // the screen is gone or it was the last one; the list refreshes on its own
    }
  };
  const addNewScreen = () => {
    if (!ydoc) return;
    const made: { screenId?: string; variantId?: string } = {};
    ydoc.transact(() => {
      Object.assign(made, addScreen(ydoc));
    }, origin);
    if (made.screenId && made.variantId) go(M.wantOf(made.screenId, made.variantId));
  };
  const addNewVariant = () => {
    if (!ydoc || !view || view.partId) return;
    try {
      go(M.wantOf(view.screenId, createVariant(ydoc, view.screenId, view.variantId, {}, origin)));
    } catch {
      // the screen or variant was removed meanwhile
    }
  };
  const insertPart = (partId: string) => {
    const board = boardRef.current?.getBoundingClientRect();
    const areaBox = areaRef.current?.getBoundingClientRect();
    if (!target || !view || !board || !areaBox || zoom <= 0) return;
    const id = M.addPart(target, partId, visibleCentre(areaBox, board, zoom), selectedId ?? undefined);
    if (id) setSelectedId(id);
    setSheetOpen(false);
  };

  for (const s of data.suggestions) if (s.status === "pending") seenPending.current.add(s.id);
  const cards = view ? cardSuggestions(data.suggestions, view.screenId, view.variantId, seenPending.current, hidden) : [];
  const ghostSugg = ghostId ? data.suggestions.find((s) => s.id === ghostId && s.status === "pending") : undefined;
  useEffect(() => {
    if (ghostId && data.suggestions.length > 0 && !ghostSugg) setGhostId(null);
  }, [ghostId, ghostSugg, data.suggestions.length]);
  const ghost = useMemo(() => {
    if (!ydoc || !view || !ghostSugg) return undefined;
    const g = ghostView(ydoc, view, ghostSugg);
    if (!g) return undefined;
    const art = renderView(g.view);
    return art.kind === "ok" ? { art, marks: g.marks } : undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ydoc, view, ghostSugg?.id]);

  const act: SuggestionActions = {
    ghostId,
    onToggleGhost: (id) => {
      // a suggestion on another screen: show that screen first, or the ghost has nothing to draw on
      const s = data.suggestions.find((x) => x.id === id);
      if (s && view && (s.screen !== view.screenId || s.variant !== view.variantId)) {
        go({ screen: s.screen, variant: s.variant });
        setGhostId(id);
        return;
      }
      setGhostId((g) => (g === id ? null : id));
    },
    onApply: (id) => {
      if (ydoc && me) applySuggestion(ydoc, id, me, origin);
      setGhostId(null);
    },
    onDismiss: (id) => {
      if (ydoc && me) dismissSuggestion(ydoc, id, me, origin);
      setGhostId(null);
    },
  };

  const pickThread = (id: string | null) => {
    setThreadId(id);
    if (id) {
      setThreadsOpen(true);
      setSide(null);
    }
  };
  const leaveCommentMode = () => {
    setCommentMode(false);
    setDraft(null);
  };
  const toggleCommentMode = () => {
    if (commentMode) return leaveCommentMode();
    setCommentMode(true);
    setSelectedId(null);
    setSheetOpen(false);
    setLayersOpen(false);
  };
  const toggleThreads = () => {
    setThreadsOpen((o) => !o);
    setThreadId(null);
    setSide(null);
  };
  const post = (body: string, assignee: "llm" | "human") => {
    if (!ydoc || !view || !me || !draft) return;
    const id = createComment(
      ydoc,
      {
        screen: view.screenId,
        variant: view.variantId,
        region: draft,
        elementIds: idsInRegion(view.elements, view.canvas, draft),
        author: me,
        body,
        assignee,
      },
      origin,
    );
    leaveCommentMode();
    pickThread(id);
  };

  const commentModeRef = useRef(commentMode);
  commentModeRef.current = commentMode;
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target)) return;
      const sc = shortcutOf(e);
      if (sc) {
        e.preventDefault();
        undoRef.current[sc]();
        return;
      }
      if (e.key === "Escape") {
        setSelectedId(null);
        if (commentModeRef.current) {
          setCommentMode(false);
          setDraft(null);
        }
      }
      else if (e.key === "Delete" || e.key === "Backspace") actionsRef.current?.remove();
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d" && actionsRef.current) {
        e.preventDefault();
        actionsRef.current.duplicate();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const add = (type: string) => {
    const board = boardRef.current?.getBoundingClientRect();
    const areaBox = areaRef.current?.getBoundingClientRect();
    if (!target || !view || !board || !areaBox || zoom <= 0) return;
    const centre = visibleCentre(areaBox, board, zoom);
    const id = M.addElement(target, type, centre, selectedId ?? undefined);
    if (id) setSelectedId(id);
    setSheetOpen(false);
  };

  // phone: keep the selected element above the edit sheet
  const showEditSheet = phone && !!selected && !sheetOpen && side === null && mode === "edit";
  useEffect(() => {
    if (!showEditSheet || !selected || !view) return;
    const frame = requestAnimationFrame(() => {
      const scroller = areaRef.current;
      const board = boardRef.current;
      if (!scroller || !board) return;
      const a = scroller.getBoundingClientRect();
      const b = board.getBoundingClientRect();
      const r = elementRect(selected, view.size);
      const top = b.top + r.y * zoom;
      const bottom = top + r.h * zoom;
      const sheetTop = document.querySelector(".sheet.edit")?.getBoundingClientRect().top ?? window.innerHeight * 0.5;
      // keep the resize handle (44 px, centred on the bottom-right corner) above the sheet too
      const visibleBottom = Math.min(a.bottom, sheetTop) - 26;
      if (bottom > visibleBottom) scroller.scrollTop += Math.min(bottom - visibleBottom, Math.max(0, top - a.top - 8));
    });
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showEditSheet, selectedId, selected?.y, selected?.h]);

  let body;
  if (!session) {
    body = <p className="note">Open this page from the link the server gave you (doc and token missing).</p>;
  } else if (rendered.kind === "error") {
    body = <p className="note error">{rendered.message}</p>;
  } else if (!art || !view || zoom <= 0) {
    body = <p className="note">{status === "offline" ? "Waiting for the server" : "Loading"}</p>;
  } else {
    body = (
      <Canvas
        view={view}
        art={art}
        zoom={zoom}
        selectedId={selected?.id ?? null}
        onSelect={setSelectedId}
        onCommit={(id, rect) => target && M.moveResize(target, id, rect)}
        onLabel={(id, label) => target && M.setLabel(target, id, label)}
        peers={peers}
        presence={presence}
        boardRef={boardRef}
        commentMode={commentMode}
        commentLocked={draft !== null}
        onRegion={setDraft}
        onPinch={onPinch}
        onTapEmpty={(pt) => {
          const id = commentAt(shownThreads, pt);
          if (id) pickThread(id);
        }}
        under={ghost && <GhostLayer art={ghost.art} marks={ghost.marks} zoom={zoom} margin={margin} />}
        overlayExtra={
          <CommentLayer
            comments={shownThreads}
            pins={pins}
            orphaned={orphaned}
            zoom={zoom}
            view={view}
            selectedId={threadId}
            draft={draft}
            onPick={pickThread}
          />
        }
      >
        {!phone && draft && (
          <section className="popover" role="dialog" aria-label="New comment" style={popoverStyle(draft, zoom, view.size.w)}>
            <CommentForm onCancel={() => setDraft(null)} onPost={post} />
          </section>
        )}
        {!phone && selected && actions && (
          <PropertyBar
            el={selected}
            rect={elementRect(selected, view.size)}
            zoom={zoom}
            boardRef={boardRef}
            areaRef={areaRef}
            actions={actions}
          />
        )}
      </Canvas>
    );
  }

  const pct = Math.round(zoom * 100);

  const previewNode = preview && (
    <PreviewPane
      title={preview.summary}
      data={previewFor?.data}
      loading={!previewFor}
      error={previewFor?.error === true}
      seed={view?.seed}
      busy={busy}
      onRestore={doRestore}
      onClose={() => setPreview(null)}
    />
  );
  const curName = view?.screenName ?? "";

  const threadProps = {
    threads: [...threads, ...goneThreads],
    gone,
    pins,
    orphaned,
    suggestions: data.suggestions,
    selectedId: threadId,
    onSelect: pickThread,
    showResolved,
    onShowResolved: setShowResolved,
    now: now30,
    phone,
    onReply: (id: string, body: string) => ydoc && me && addReply(ydoc, id, me, body, origin),
    onStatus: (id: string, st: CommentStatus) => ydoc && setCommentStatus(ydoc, id, st, origin),
    act,
    onClose: () => {
      setThreadsOpen(false);
      setThreadId(null);
    },
  };

  // phone: keep the marked region above the comment sheet
  useEffect(() => {
    if (!phone || !draft) return;
    const frame = requestAnimationFrame(() => {
      const scroller = areaRef.current;
      const board = boardRef.current;
      if (!scroller || !board) return;
      const sheetTop = document.querySelector(".sheet.comment")?.getBoundingClientRect().top ?? window.innerHeight * 0.5;
      const bottom = board.getBoundingClientRect().top + (draft.y + draft.h) * zoom;
      if (bottom > sheetTop - 12) scroller.scrollTop += bottom - sheetTop + 12;
    });
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, draft]);

  return (
    <div className="app">
      <TopBar
        menu={
          <MenuButton
            phone={phone}
            onPick={(id: MenuItemId) => {
              if (id === "board" || id === "variants") {
                setMode(id);
                if (phone) setSide(null);
              } else if (id === "export") {
                setExportOpen(true);
              } else if (id === "share" || id === "phone") {
                setShareCard(id);
              } else if (id === "undo") {
                doUndo("self");
              } else {
                setSide(id === "parts" ? "parts" : id === "timeline" ? "timeline" : "wf");
                setThreadsOpen(false);
                setThreadId(null);
                if (phone && mode !== "edit") setMode("edit");
              }
            }}
          />
        }
        switcher={
          <Switcher
            screens={view?.screens ?? []}
            currentId={view?.screenId ?? ""}
            part={
              view?.partId
                ? {
                    name: view.screenName,
                    backTo: view.screens.find((s) => s.id === partFrom?.screen)?.name ?? view.screens[0]?.name ?? "screen",
                  }
                : undefined
            }
            onPick={(sid, vid) => go(M.wantOf(sid, vid))}
            onAdd={addNewScreen}
            onBack={backFromPart}
            onRename={(id, name) => ydoc && structureRun(() => renameScreen(ydoc, id, name, origin))}
            onDuplicate={(id) => ydoc && structureRun(() => duplicateScreen(ydoc, id, origin))}
            onMove={(id, before) => ydoc && structureRun(() => reorderScreen(ydoc, id, before, origin))}
            onDelete={(id) => ydoc && structureRun(() => deleteScreen(ydoc, id, origin))}
          />
        }
        status={status}
        peers={peers}
        phone={phone}
        hint={commentMode ? "Drag to mark an area" : undefined}
        undo={{
          state: history?.undo ?? NO_UNDO,
          onUndo: () => doUndo("self"),
          onUndoLlm: () => doUndo("llm"),
          onRedo: doRedo,
        }}
      />
      <div className="body">
        {!phone && (
          <>
            <nav className="rail" aria-label="Tools">
              <button
                type="button"
                className={`tool${panelOpen ? " on" : ""}`}
                aria-pressed={panelOpen}
                onClick={() => setPanelOpen((o) => !o)}
              >
                <Icon d={ICON_ELEMENTS} />
                <span>Elements</span>
              </button>
              <button
                type="button"
                className={`tool${commentMode ? " on" : ""}`}
                aria-pressed={commentMode}
                onClick={toggleCommentMode}
              >
                <Icon d={ICON_COMMENT} />
                <span>Comment</span>
              </button>
              <button
                type="button"
                className={`tool${threadsOpen ? " on" : ""}`}
                aria-pressed={threadsOpen}
                onClick={toggleThreads}
              >
                <Icon d={ICON_THREADS} />
                <span>Threads</span>
              </button>
            </nav>
            {panelOpen && (
              <aside className="panel">
                <ElementPicker
                  layout="list"
                  hint="Click to add it. Select on canvas to edit."
                  onAdd={add}
                  {...(view && !view.partId ? { parts: view.parts, onAddPart: insertPart } : {})}
                />
              </aside>
            )}
          </>
        )}
        <div className="canvas-wrap">
          <ListeningBanner peers={peers} comments={data.comments} />
          <MirrorBanner
            changes={history?.mirrorChanged ?? []}
            onChoose={(path, action) => doMirror(path, action)}
            confirm={mirrorConfirm}
            onForce={(path) => doMirror(path, "import", true)}
            onCancel={() => setMirrorConfirm(null)}
          />
          {view && curScreen && curScreen.variants.length >= 2 && (
            <VariantTabs
              screen={curScreen}
              currentId={view.variantId}
              onPick={(vid) => go(M.wantOf(view.screenId, vid))}
              onAdd={addNewVariant}
            />
          )}
          <div className="canvas-area">
          <main className="canvas" ref={areaRef} data-testid="canvas-scroller">
            <div className="stage" style={{ padding: `${PAD + margin.y * zoom}px ${PAD + margin.x * zoom}px` }}>
              {body}
            </div>
            {(showEditSheet || (phone && draft)) && <div className="sheet-room" />}
          </main>
          {cards.length > 0 && (
            <SuggestionCard
              items={cards}
              act={act}
              onAck={(id) => setHidden((h) => new Set(h).add(id))}
            />
          )}
          {view && zoom > 0 && (
            <div className="zoom" role="group" aria-label="Zoom">
              <button type="button" aria-label="Zoom out" onClick={() => zoomStep(-1)}>
                -
              </button>
              <button type="button" className="pct" title="Fit to view" aria-label="Fit to view" onClick={fitView}>
                {pct}%
              </button>
              <button type="button" aria-label="Zoom in" onClick={() => zoomStep(1)}>
                +
              </button>
              <button
                type="button"
                className={`layers-btn${layersOpen ? " on" : ""}`}
                aria-pressed={layersOpen}
                aria-expanded={layersOpen}
                onClick={() => setLayersOpen((o) => !o)}
              >
                Layers
              </button>
            </div>
          )}
          {view && layersOpen && (
            <LayerList
              elements={view.elements}
              selectedId={selected?.id ?? null}
              onPick={(id) => {
                setSelectedId(id);
                setLayersOpen(false);
              }}
            />
          )}
          {ydoc && view && mode === "board" && (
            <Pane kind="main" phone={phone} title="All screens" label="All screens" onClose={() => setMode("edit")}>
              <Board
                doc={ydoc}
                origin={origin}
                currentId={view.screenId}
                phone={phone}
                onOpen={(sid, vid) => go(M.wantOf(sid, vid))}
                onAdd={addNewScreen}
              />
            </Pane>
          )}
          {ydoc && view && mode === "variants" && !view.partId && (
            <Pane kind="main" phone={phone} title={`Variants of ${view.screenName}`} label="Variants" onClose={() => setMode("edit")}>
              <Variants
                key={view.screenId}
                doc={ydoc}
                origin={origin}
                screenId={view.screenId}
                phone={phone}
                onPick={(vid) => go(M.wantOf(view.screenId, vid))}
              />
            </Pane>
          )}
          {!phone && previewNode && <div className="pane preview-pane">{previewNode}</div>}
          </div>
        </div>
        {side === "timeline" && (
          <Pane kind="side" phone={phone} title="Timeline" label="Timeline" onClose={() => setSide(null)}>
            <TimelineBody
              history={history}
              error={historyError}
              now={Date.now()}
              active={preview?.target ?? null}
              onPick={(target, summary) =>
                setPreview((p) => (p && JSON.stringify(p.target) === JSON.stringify(target) ? null : { target, summary }))
              }
              onCheckpoint={doCheckpoint}
              onUndoLlm={() => doUndo("llm")}
              onRedo={doRedo}
              busy={busy}
              {...(phone && previewNode ? { preview: previewNode } : {})}
            />
          </Pane>
        )}
        {side === "parts" && ydoc && view && (
          <Pane kind="side" phone={phone} title="Parts" label="Parts" onClose={() => setSide(null)}>
            <PartsPanel doc={ydoc} origin={origin} parts={view.parts} currentPartId={view.partId} onOpen={openPart} />
          </Pane>
        )}
        {side === "wf" && view && (
          <Pane kind="side" phone={phone} title=".wf" label=".wf" badge="Read only" onClose={() => setSide(null)}>
            <WfDrawer view={view} selectedId={selectedId} onSelect={setSelectedId} />
          </Pane>
        )}
        {!phone && threadsOpen && (
          <aside className="panel threads" aria-label="Threads">
            <ThreadsPanel {...threadProps} />
          </aside>
        )}
      </div>
      {phone && (
        <nav className="toolbar" aria-label="Tools">
          <button type="button" className="tool" onClick={() => setSheetOpen(true)}>
            <Icon d={ICON_ELEMENTS} />
            <span>Elements</span>
          </button>
          <button
            type="button"
            className={`tool${commentMode ? " on" : ""}`}
            aria-pressed={commentMode}
            onClick={toggleCommentMode}
          >
            <Icon d={ICON_COMMENT} />
            <span>Comment</span>
          </button>
          <button type="button" className={`tool${threadsOpen ? " on" : ""}`} aria-pressed={threadsOpen} onClick={toggleThreads}>
            <Icon d={ICON_THREADS} />
            <span>Threads</span>
          </button>
        </nav>
      )}
      {phone && sheetOpen && (
        <ElementsSheet
          onAdd={add}
          onClose={() => setSheetOpen(false)}
          {...(view && !view.partId ? { parts: view.parts, onAddPart: insertPart } : {})}
        />
      )}
      {phone && draft && (
        <section className="sheet comment" role="dialog" aria-label="New comment">
          <CommentForm onCancel={() => setDraft(null)} onPost={post} />
        </section>
      )}
      {phone && threadsOpen && !draft && (
        <>
          <div
            className="backdrop"
            onClick={() => {
              setThreadsOpen(false);
              setThreadId(null);
            }}
          />
          <section className="sheet threads" role="dialog" aria-label="Threads">
            <div className="grab" aria-hidden="true" />
            <ThreadsPanel {...threadProps} />
          </section>
        </>
      )}
      {showEditSheet && selected && actions && <EditSheet el={selected} actions={actions} />}
      {exportOpen && session && view && !view.partId && (
        <ExportSheet
          session={session}
          screen={view.screenId}
          variant={view.variantId}
          name={curName}
          phone={phone}
          onClose={() => setExportOpen(false)}
        />
      )}
      {shareCard === "share" && session && <ShareCard session={session} phone={phone} onClose={() => setShareCard(null)} />}
      {shareCard === "phone" && session && <OpenOnPhoneCard session={session} phone={phone} onClose={() => setShareCard(null)} />}
      {!profile && <NamePrompt onDone={setProfile} />}
    </div>
  );
}
