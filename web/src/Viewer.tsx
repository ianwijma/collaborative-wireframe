import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { isOrphaned, pinNumbers } from "../../src/model/comments";
import { artMargin, Canvas } from "./Canvas";
import { CommentLayer } from "./Comments";
import { threadsFor, useCommentData } from "./comments";
import { fitScale } from "./fit";
import { boardOriginFor, clampZoom, midpoint, scrollToOrigin, stepZoom, toCanvas, type Point } from "./geometry";
import { useIsPhone, useSize } from "./hooks";
import * as M from "./model";
import { useNow, type Presence } from "./presence";
import { useRendered } from "./render";
import { readSession, useSync } from "./sync";
import { ThreadsPanel } from "./Threads";
import { variantLetter, variantTitle } from "./structure";

const PAD = 8;
const NO_PRESENCE: Presence = { setView() {}, setSelection() {}, setCursor() {}, setDragging() {} };
const CHIP_LABEL = { connecting: "Connecting", synced: "Synced", offline: "Offline" } as const;
const NO_ACT = { ghostId: null, onToggleGhost() {}, onApply() {}, onDismiss() {} };

/**
 * The public share link (`view=1`, D56): the canvas, a screen switch, zoom and pan, and the comment threads to
 * read. It has no editing code at all: nothing here writes to the doc, and the server drops writes anyway.
 */
export function Viewer() {
  const [session] = useState(() => readSession());
  const { ydoc, status } = useSync(session);
  const [want, setWant] = useState<M.ViewWant | null>(null);
  const view = M.useView(ydoc, want);
  const rendered = useRendered(view);
  const phone = useIsPhone();
  const [areaRef, area] = useSize<HTMLElement>();
  const boardRef = useRef<HTMLDivElement>(null);
  const [zoomMode, setZoomMode] = useState<"fit" | number>("fit");

  const data = useCommentData(ydoc);
  const now = useNow(30_000);
  const [threadsOpen, setThreadsOpen] = useState(false);
  const [threadId, setThreadId] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);

  const art = rendered.kind === "ok" ? rendered : undefined;
  const margin = art && view ? artMargin(art, view.size) : { x: 0, y: 0 };
  const fit = view ? fitScale(area, art ? { w: art.width, h: art.height } : view.size, PAD) : 0;
  const zoom = zoomMode === "fit" ? fit : zoomMode;

  // zoom keeps canvas point `anchor` under client point `at` (finger midpoint for a pinch, the middle for the buttons)
  const anchorRef = useRef<{ anchor: Point; at: Point } | null>(null);
  const [anchorTick, setAnchorTick] = useState(0);
  const zoomAt = (next: number, anchor: Point, at: Point) => {
    anchorRef.current = { anchor, at };
    setZoomMode(clampZoom(next));
    setAnchorTick((n) => n + 1);
  };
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
    const next = scrollToOrigin({ x: scroller.scrollLeft, y: scroller.scrollTop }, board.getBoundingClientRect(), boardOriginFor(t.anchor, t.at, zoom));
    scroller.scrollLeft = next.x;
    scroller.scrollTop = next.y;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchorTick]);

  // one finger drags the page along (the canvas overlay keeps two-finger pinch and pan for itself)
  const fingers = useRef(new Map<number, Point>());
  const pan = (e: PointerEvent<HTMLElement>, kind: "down" | "move" | "up") => {
    if (e.pointerType === "mouse") return;
    const scroller = areaRef.current;
    const pts = fingers.current;
    if (kind === "up") return void pts.delete(e.pointerId);
    const prev = pts.get(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (kind === "move" && prev && pts.size === 1 && scroller) {
      scroller.scrollLeft -= e.clientX - prev.x;
      scroller.scrollTop -= e.clientY - prev.y;
    }
  };

  const threads = view ? threadsFor(data.comments, view.screenId, view.variantId) : [];
  const pins = useMemo(() => pinNumbers(data.comments), [data.comments]);
  const elementIds = new Set(view?.elements.map((e) => e.id));
  const orphaned = new Set(threads.filter((c) => isOrphaned(c, elementIds)).map((c) => c.id));
  const shownThreads = threads.filter((c) => c.status !== "resolved" || showResolved || c.id === threadId);
  const pickThread = (id: string | null) => {
    setThreadId(id);
    if (id) setThreadsOpen(true);
  };
  const closeThreads = () => {
    setThreadsOpen(false);
    setThreadId(null);
  };
  const threadProps = {
    threads,
    gone: new Map<string, string>(),
    pins,
    orphaned,
    suggestions: data.suggestions,
    selectedId: threadId,
    onSelect: pickThread,
    showResolved,
    onShowResolved: setShowResolved,
    now,
    phone,
    readOnly: true,
    onReply: () => {},
    onStatus: () => {},
    act: NO_ACT,
    onClose: closeThreads,
  };

  const curScreen = view && !view.partId ? view.screens.find((s) => s.id === view.screenId) : undefined;
  const pct = Math.round(zoom * 100);

  let body;
  if (!session) {
    body = <p className="note">Open this page from the link you were given (doc and token missing).</p>;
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
        selectedId={null}
        readOnly
        onSelect={() => {}}
        onCommit={() => {}}
        onLabel={() => {}}
        peers={[]}
        presence={NO_PRESENCE}
        boardRef={boardRef}
        onPinch={(t) => zoomAt(t.zoom, t.anchor, t.at)}
        overlayExtra={
          <CommentLayer
            comments={shownThreads}
            pins={pins}
            orphaned={orphaned}
            zoom={zoom}
            view={view}
            selectedId={threadId}
            draft={null}
            onPick={pickThread}
          />
        }
      />
    );
  }

  return (
    <div className="app viewer" data-testid="viewer">
      <header className="bar">
        <h1 className="name viewer-title">Shared wireframe</h1>
        {view && view.screens.length > 0 && (
          <select
            className="viewer-select"
            aria-label="Screen"
            data-testid="viewer-screens"
            value={view.screenId}
            onChange={(e) => {
              const s = view.screens.find((x) => x.id === e.target.value);
              if (s) {
                setWant(M.wantOf(s.id, s.main));
                closeThreads();
              }
            }}
          >
            {view.screens.map((s, i) => (
              <option key={s.id} value={s.id}>
                {`${s.name} - ${i + 1} of ${view.screens.length}`}
              </option>
            ))}
          </select>
        )}
        <span className="badge viewonly" role="status" data-testid="viewer-badge">
          View only
        </span>
        <span className={`chip ${status}`} role="status" title={CHIP_LABEL[status]}>
          <span className="dot-s" aria-hidden="true" />
          <span className="chip-text">{CHIP_LABEL[status]}</span>
        </span>
        <button
          type="button"
          className={`btn small${threadsOpen ? " on" : ""}`}
          aria-pressed={threadsOpen}
          data-testid="viewer-threads"
          onClick={() => (threadsOpen ? closeThreads() : setThreadsOpen(true))}
        >
          Threads
        </button>
      </header>
      <div className="body">
        <div className="canvas-wrap">
          {view && curScreen && curScreen.variants.length >= 2 && (
            <div className="vtabs" role="tablist" aria-label="Variants">
              {curScreen.variants.map((v, i) => {
                const letter = variantLetter(i);
                const on = v.id === view.variantId;
                return (
                  <button
                    key={v.id}
                    type="button"
                    role="tab"
                    className={`vtab${on ? " on" : ""}`}
                    aria-selected={on}
                    onClick={() => setWant(M.wantOf(view.screenId, v.id))}
                  >
                    {variantTitle(letter, v.name)}
                  </button>
                );
              })}
            </div>
          )}
          <div className="canvas-area">
            <main
              className="canvas"
              ref={areaRef}
              data-testid="canvas-scroller"
              onPointerDown={(e) => pan(e, "down")}
              onPointerMove={(e) => pan(e, "move")}
              onPointerUp={(e) => pan(e, "up")}
              onPointerCancel={(e) => pan(e, "up")}
            >
              <div className="stage" style={{ padding: `${PAD + margin.y * zoom}px ${PAD + margin.x * zoom}px` }}>
                {body}
              </div>
            </main>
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
              </div>
            )}
          </div>
        </div>
        {!phone && threadsOpen && (
          <aside className="panel threads" aria-label="Threads">
            <ThreadsPanel {...threadProps} />
          </aside>
        )}
      </div>
      {phone && threadsOpen && (
        <>
          <div className="backdrop" onClick={closeThreads} />
          <section className="sheet threads" role="dialog" aria-label="Threads">
            <div className="grab" aria-hidden="true" />
            <ThreadsPanel {...threadProps} />
          </section>
        </>
      )}
    </div>
  );
}
