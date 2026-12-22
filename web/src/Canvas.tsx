import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { PART_TYPE } from "../../src/catalog/catalog";
import type { RegionRect } from "../../src/model/comments";
import type { Element } from "../../src/model/types";
import { regionFromDrag, regionFromTap } from "./comments";
import {
  capabilities,
  changedFields,
  elementRect,
  endpoints,
  gridFor,
  hitTest,
  midpoint,
  movedEndpoint,
  movedPosition,
  resizedSize,
  toCanvas,
  type Point,
  type Rect,
  type RectWrite,
} from "./geometry";
import {
  NO_TOUCHES,
  beginGesture,
  endGesture,
  ownsPointer,
  pastThreshold,
  pinchNow,
  touchDown,
  touchMove,
  touchUp,
  type Gesture,
  type GestureMode,
  type TouchState,
} from "./gesture";
import { usesLabel } from "./EditControls";
import type { View } from "./model";
import { CURSOR_HIDE_MS, useNow, type Peer, type Presence } from "./presence";

/** IW draws the canvas inside a margin; the overlay is aligned to the canvas, so the art is shifted by it. */
export function artMargin(art: { width: number; height: number }, size: { w: number; h: number }): { x: number; y: number } {
  return { x: Math.max(0, (art.width - size.w) / 2), y: Math.max(0, (art.height - size.h) / 2) };
}

const HIT_TOLERANCE_PX = 6;

interface Preview {
  id: string;
  rect: Rect;
  /** the element as it will be after release (for handle positions) */
  el: Element;
  /** fields to write on release (only these are compared and written) */
  write: RectWrite;
}

export interface CanvasProps {
  view: View;
  art: { svg: string; width: number; height: number };
  zoom: number;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onCommit: (id: string, rect: RectWrite) => void;
  onLabel: (id: string, label: string) => void;
  peers: Peer[];
  presence: Presence;
  boardRef: RefObject<HTMLDivElement | null>;
  /** comment mode: a drag or tap marks a region instead of selecting/moving */
  commentMode?: boolean;
  /** comment mode is on but a draft is already open: ignore canvas gestures */
  commentLocked?: boolean;
  onRegion?: (region: RegionRect) => void;
  /** tap on empty canvas (no element): lets the app pick a comment region */
  onTapEmpty?: (p: Point) => void;
  /** two-finger pinch/pan: new zoom, and the canvas point `anchor` that must sit under client point `at` */
  onPinch?: (t: { zoom: number; anchor: Point; at: Point }) => void;
  /** the public viewer: no selecting, moving, marking or label editing; pinch and scroll still work */
  readOnly?: boolean;
  /** drawn between the art and the overlay (ghost preview) */
  under?: ReactNode;
  /** drawn inside the overlay (pins, regions, draft) */
  overlayExtra?: ReactNode;
  children?: ReactNode;
}

/** IW svg as the base layer, plus an overlay (canvas px x zoom) for selection, drag preview, handles and other people. */
export function Canvas(p: CanvasProps) {
  const { view, zoom, selectedId } = p;
  const drag = useRef<Gesture | null>(null);
  const [preview, setPreviewState] = useState<Preview | null>(null);
  const previewRef = useRef<Preview | null>(null);
  const setPreview = (v: Preview | null) => {
    previewRef.current = v;
    setPreviewState(v);
  };
  const [editing, setEditing] = useState<string | null>(null);
  const [rubber, setRubberState] = useState<RegionRect | null>(null);
  const rubberRef = useRef<RegionRect | null>(null);
  const setRubber = (v: RegionRect | null) => {
    rubberRef.current = v;
    setRubberState(v);
  };

  // R4: never leave `dragging` or the cursor behind when the canvas goes away
  const presenceRef = useRef(p.presence);
  presenceRef.current = p.presence;
  useEffect(
    () => () => {
      presenceRef.current.setDragging(null);
      presenceRef.current.setCursor(null);
    },
    [],
  );

  const byId = new Map(view.elements.map((e) => [e.id, e]));
  const selected = selectedId ? byId.get(selectedId) : undefined;

  const point = (e: PointerEvent): Point => {
    const r = p.boardRef.current!.getBoundingClientRect();
    return toCanvas({ x: e.clientX, y: e.clientY }, r, zoom);
  };
  const clientPt = (e: PointerEvent): Point => ({ x: e.clientX, y: e.clientY });

  const start = (e: PointerEvent<HTMLDivElement>, mode: GestureMode, hitId: string | null, wasSelected: boolean): boolean => {
    const next: Gesture = {
      mode,
      pointerId: e.pointerId,
      touch: e.pointerType !== "mouse",
      start: clientPt(e),
      hitId,
      wasSelected,
      moved: false,
      active: false,
    };
    // R2: one pointer owns the gesture; any other pointer is ignored until it ends
    const r = beginGesture(drag.current, next);
    if (!r.accepted) return false;
    drag.current = r.gesture;
    e.currentTarget.setPointerCapture(e.pointerId);
    return true;
  };

  // pinch (D30): touch fingers are tracked in the capture phase, so handles cannot hide a second finger
  const touches = useRef<TouchState>(NO_TOUCHES);
  const cancelGesture = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.active) p.presence.setDragging(null);
    setPreview(null);
    setRubber(null);
  };
  const downCapture = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch" || !p.boardRef.current) return;
    const board = p.boardRef.current.getBoundingClientRect();
    const r = touchDown(touches.current, e.pointerId, clientPt(e), (a, b) => ({
      zoom,
      anchor: toCanvas(midpoint(a, b), board, zoom),
    }));
    touches.current = r.state;
    if (r.started) {
      // a second finger cancels the one-finger gesture without writing
      cancelGesture();
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };
  const lift = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch") touches.current = touchUp(touches.current, e.pointerId);
  };

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (p.readOnly) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (touches.current.locked) return;
    if (editing) return;
    if (p.commentMode) {
      if (!p.commentLocked) start(e, "region", null, false);
      return;
    }
    const hit = hitTest(view.elements, point(e), view.size, HIT_TOLERANCE_PX / zoom);
    if (!start(e, "move", hit, hit !== null && hit === selectedId)) return;
    if (e.pointerType === "mouse" && hit && hit !== selectedId) p.onSelect(hit);
  };

  const downHandle = (mode: GestureMode) => (e: PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (!selected || touches.current.locked) return;
    start(e, mode, selected.id, true);
  };

  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch" && touches.current.pts.has(e.pointerId)) {
      touches.current = touchMove(touches.current, e.pointerId, clientPt(e));
      const now = pinchNow(touches.current);
      if (now) {
        p.onPinch?.(now);
        return;
      }
      if (touches.current.locked) return;
    }
    p.presence.setCursor(point(e));
    const d = drag.current;
    if (!ownsPointer(d, e.pointerId)) return;
    const sx = e.clientX - d.start.x;
    const sy = e.clientY - d.start.y;
    if (!d.moved && !pastThreshold(sx, sy)) return;
    d.moved = true;
    if (d.mode === "region") {
      const board = p.boardRef.current!.getBoundingClientRect();
      setRubber(regionFromDrag(toCanvas(d.start, board, zoom), point(e), view.size, gridFor(e)));
      return;
    }
    const el = d.hitId ? byId.get(d.hitId) : undefined;
    if (!el) return;
    const caps = capabilities(el.type);
    const allowed =
      d.mode === "resize" ? caps.resize : d.mode === "move" ? caps.move && (!d.touch || d.wasSelected) : caps.endpoints;
    if (!allowed) return;
    if (!d.active) {
      d.active = true;
      p.presence.setDragging(el.id);
    }
    const dx = sx / zoom;
    const dy = sy / zoom;
    const grid = gridFor(e);
    let write: RectWrite;
    if (d.mode === "move") write = movedPosition(el, dx, dy, grid);
    else if (d.mode === "resize") write = resizedSize(el, dx, dy, grid);
    else write = movedEndpoint(el, d.mode, dx, dy, grid);
    const merged: Element = { ...el, ...write };
    setPreview({ id: el.id, rect: elementRect(merged, view.size), el: merged, write });
  };

  const end = (e: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const r = endGesture(drag.current, e.pointerId);
    drag.current = r.gesture;
    const d = r.ended;
    if (!d) return;
    if (d.mode === "region") {
      const drawn = rubberRef.current;
      setRubber(null);
      if (cancelled) return;
      if (d.moved && drawn) p.onRegion?.(drawn);
      else if (!d.moved) {
        const at = point(e);
        const hit = hitTest(view.elements, at, view.size, HIT_TOLERANCE_PX / zoom);
        const el = hit ? byId.get(hit) : undefined;
        p.onRegion?.(regionFromTap(at, el ? elementRect(el, view.size) : null, view.size, gridFor(e)));
      }
      return;
    }
    if (d.active) p.presence.setDragging(null);
    const pv = previewRef.current;
    if (pv && !cancelled) {
      const changed = changedFields(byId.get(pv.id), pv.write);
      if (Object.keys(changed).length > 0) p.onCommit(pv.id, changed);
    }
    setPreview(null);
    if (!d.moved && !cancelled && d.mode === "move") {
      p.onSelect(d.hitId);
      if (!d.hitId) p.onTapEmpty?.(point(e));
    }
  };

  const leave = () => p.presence.setCursor(null);

  const dbl = (e: MouseEvent<HTMLDivElement>) => {
    if (p.readOnly) return;
    const r = p.boardRef.current!.getBoundingClientRect();
    const hit = hitTest(view.elements, toCanvas({ x: e.clientX, y: e.clientY }, r, zoom), view.size, HIT_TOLERANCE_PX / zoom);
    const el = hit ? byId.get(hit) : undefined;
    if (el && usesLabel(el)) {
      p.onSelect(el.id);
      setEditing(el.id);
    }
  };

  const editEl = editing ? byId.get(editing) : undefined;
  const selEl = selected ? (preview?.id === selected.id ? preview.el : selected) : undefined;
  const selRect = selEl ? (preview?.id === selEl.id ? preview.rect : elementRect(selEl, view.size)) : undefined;
  const caps = selected ? capabilities(selected.type) : undefined;
  const ends = selEl && caps?.endpoints ? endpoints(selEl) : undefined;

  return (
    <div
      className={`board${p.commentMode ? " commenting" : ""}`}
      ref={p.boardRef}
      data-testid="canvas-board"
      data-zoom={zoom}
      style={{ width: view.size.w * zoom, height: view.size.h * zoom }}
    >
      {/* SVG comes from IW's render_svg of our own generated .wf. */}
      <div
        className="art"
        style={{
          left: -artMargin(p.art, view.size).x * zoom,
          top: -artMargin(p.art, view.size).y * zoom,
          width: p.art.width * zoom,
          height: p.art.height * zoom,
        }}
        dangerouslySetInnerHTML={{ __html: p.art.svg }}
      />
      {p.under}
      <div
        className="overlay"
        data-testid="canvas-overlay"
        onPointerDownCapture={downCapture}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={(e) => {
          lift(e);
          end(e, false);
        }}
        onPointerCancel={(e) => {
          lift(e);
          end(e, true);
        }}
        onLostPointerCapture={(e) => end(e, true)}
        onPointerLeave={leave}
        onDoubleClick={dbl}
      >
        {view.elements
          .filter((e) => e.type === PART_TYPE)
          .map((e) => {
            const name = view.parts.find((x) => x.id === e.props.partId)?.name;
            return (
              <div
                key={e.id}
                className={`part-inst${name === undefined ? " missing" : ""}`}
                data-testid="part-instance"
                data-element={e.id}
                style={box(elementRect(e, view.size), zoom)}
              >
                <span className="part-tag">{name ?? "Missing part"}</span>
              </div>
            );
          })}
        <PeerLayer view={view} peers={p.peers} zoom={zoom} />
        {p.overlayExtra}
        {rubber && <div className="draft" style={box(rubber, zoom)} />}
        {selected && selRect && !preview && (
          <div className="sel" style={box(selRect, zoom)} />
        )}
        {preview && <div className="ghost" style={box(preview.rect, zoom)} />}
        {selected && selRect && caps?.resize && (
          <div
            className="handle"
            style={{ left: (selRect.x + selRect.w) * zoom - 22, top: (selRect.y + selRect.h) * zoom - 22 }}
            onPointerDown={downHandle("resize")}
            aria-label="Resize"
            role="separator"
          />
        )}
        {ends &&
          (["start", "end"] as const).map((which) => (
            <div
              key={which}
              className={`handle endpoint ${which}`}
              style={{ left: ends[which].x * zoom - 22, top: ends[which].y * zoom - 22 }}
              onPointerDown={downHandle(which)}
              aria-label={which === "start" ? "Line start" : "Line end"}
              role="separator"
            />
          ))}
        <CursorLayer view={view} peers={p.peers} zoom={zoom} />
      </div>
      {editEl && (
        <div
          className="inline-edit"
          style={{ left: elementRect(editEl, view.size).x * zoom, top: elementRect(editEl, view.size).y * zoom, minWidth: Math.max(120, elementRect(editEl, view.size).w * zoom) }}
          onBlur={() => setEditing(null)}
        >
          <InlineLabel
            el={editEl}
            onCommit={(s) => {
              p.onLabel(editEl.id, s);
              setEditing(null);
            }}
            onCancel={() => setEditing(null)}
          />
        </div>
      )}
      {p.children}
    </div>
  );
}

function InlineLabel({ el, onCommit, onCancel }: { el: { props: { label?: string } }; onCommit: (s: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(el.props.label ?? "");
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    if (save) onCommit(v);
    else onCancel();
  };
  return (
    <input
      autoFocus
      className="label-input inline"
      value={v}
      aria-label="Label"
      onChange={(e) => setV(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(true);
        else if (e.key === "Escape") {
          e.stopPropagation();
          finish(false);
        }
      }}
    />
  );
}

function box(r: Rect, zoom: number) {
  return { left: r.x * zoom, top: r.y * zoom, width: Math.max(r.w * zoom, 2), height: Math.max(r.h * zoom, 2) };
}

function PeerLayer({ view, peers, zoom }: { view: View; peers: Peer[]; zoom: number }) {
  const byId = new Map(view.elements.map((e) => [e.id, e]));
  const out: ReactNode[] = [];
  for (const peer of peers) {
    if (peer.screen !== view.screenId || peer.variant !== view.variantId) continue;
    const ids = new Set(peer.selection);
    if (peer.dragging) ids.add(peer.dragging);
    for (const id of ids) {
      const el = byId.get(id);
      if (!el) continue;
      const moving = peer.dragging === id;
      out.push(
        <div
          key={`${peer.clientId}:${id}`}
          className={`peer-box${moving ? " moving" : ""}`}
          style={{ ...box(elementRect(el, view.size), zoom), borderColor: peer.user.color }}
        >
          <span className="tag" style={{ background: peer.user.color }}>
            {moving ? `${peer.user.name} is moving this` : peer.user.name}
          </span>
        </div>,
      );
    }
  }
  return <>{out}</>;
}

function CursorLayer({ view, peers, zoom }: { view: View; peers: Peer[]; zoom: number }) {
  const now = useNow(1000);
  return (
    <>
      {peers.map((peer) => {
        if (peer.user.kind !== "human" || !peer.cursor) return null;
        if (peer.screen !== view.screenId || peer.variant !== view.variantId) return null;
        if (now - peer.cursorAt > CURSOR_HIDE_MS) return null;
        return (
          <div key={peer.clientId} className="peer-cursor" style={{ left: peer.cursor.x * zoom, top: peer.cursor.y * zoom }}>
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path d="M1 1l6 14 2-6 6-2z" fill={peer.user.color} stroke="#fff" strokeWidth="1" strokeLinejoin="round" />
            </svg>
            <span className="tag" style={{ background: peer.user.color }}>
              {peer.user.name}
            </span>
          </div>
        );
      })}
    </>
  );
}
