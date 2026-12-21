import { useEffect, useMemo, useRef, useState } from "react";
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
import { artMargin, Canvas } from "./Canvas";
import { authorOf, cardSuggestions, commentAt, notListening, threadsFor, useCommentData } from "./comments";
import { CommentForm, CommentLayer, GhostLayer, popoverStyle } from "./Comments";
import { ElementPicker } from "./ElementPicker";
import { ghostView } from "./ghost";
import { SuggestionCard, ThreadsPanel, type SuggestionActions } from "./Threads";
import type { EditActions } from "./EditControls";
import { fitScale } from "./fit";
import { elementRect, stepZoom, visibleCentre } from "./geometry";
import { useIsPhone, useSize } from "./hooks";
import * as M from "./model";
import { LayerList } from "./Layers";
import { NamePrompt } from "./NamePrompt";
import { readProfile, type Profile } from "./identity";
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

  // IW draws the canvas inside a margin; fit the whole art so the margin is never clipped
  const art = rendered.kind === "ok" ? rendered : undefined;
  const margin = art && view ? artMargin(art, view.size) : { x: 0, y: 0 };
  const fit = view ? fitScale(area, art ? { w: art.width, h: art.height } : view.size, PAD) : 0;
  const zoom = zoomMode === "fit" ? fit : zoomMode;

  const selected = view?.elements.find((e) => e.id === selectedId);

  // selection: clear when someone else deletes the element
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!view || !selectedId) return;
    if (selected) seen.current = selectedId;
    else if (seen.current === selectedId) setSelectedId(null);
  }, [view, selectedId, selected]);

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

  const actions: EditActions | undefined =
    target && selected
      ? {
          setLabel: (id, s) => M.setLabel(target, id, s),
          setSize: (n) => M.setSize(target, selected.id, n),
          setFlags: (f) => M.setFlags(target, selected.id, f),
          duplicate: () => {
            const id = M.duplicate(target, selected.id);
            if (id) setSelectedId(id);
          },
          layer: (dir) => M.layerStep(target, selected.id, dir),
          remove: () => {
            M.remove(target, selected.id);
            setSelectedId(null);
          },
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
        setWant({ screen: s.screen, variant: s.variant });
        setSelectedId(null);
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
    if (id) setThreadsOpen(true);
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
  const showEditSheet = phone && !!selected && !sheetOpen;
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

  const threadProps = {
    threads,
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
        screenName={view?.screenName ?? ""}
        status={status}
        peers={peers}
        phone={phone}
        hint={commentMode ? "Drag to mark an area" : undefined}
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
                <ElementPicker layout="list" hint="Click to add it. Select on canvas to edit." onAdd={add} />
              </aside>
            )}
          </>
        )}
        <div className="canvas-wrap">
          <ListeningBanner peers={peers} comments={data.comments} />
          <div className="canvas-area">
          <main className="canvas" ref={areaRef}>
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
              <button type="button" aria-label="Zoom out" onClick={() => setZoomMode(stepZoom(zoom, -1))}>
                -
              </button>
              <button type="button" className="pct" title="Fit to view" aria-label="Fit to view" onClick={() => setZoomMode("fit")}>
                {pct}%
              </button>
              <button type="button" aria-label="Zoom in" onClick={() => setZoomMode(stepZoom(zoom, 1))}>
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
          </div>
        </div>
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
      {phone && sheetOpen && <ElementsSheet onAdd={add} onClose={() => setSheetOpen(false)} />}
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
      {!profile && <NamePrompt onDone={setProfile} />}
    </div>
  );
}
