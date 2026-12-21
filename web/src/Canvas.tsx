import { useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { capabilities, elementRect, hitTest, movedPosition, resizedSize, sameRect, toCanvas, type Point, type Rect } from "./geometry";
import { usesLabel } from "./EditControls";
import type { View } from "./model";
import { CURSOR_HIDE_MS, useNow, type Peer, type Presence } from "./presence";

/** IW draws the canvas inside a margin; the overlay is aligned to the canvas, so the art is shifted by it. */
export function artMargin(art: { width: number; height: number }, size: { w: number; h: number }): { x: number; y: number } {
  return { x: Math.max(0, (art.width - size.w) / 2), y: Math.max(0, (art.height - size.h) / 2) };
}

const MOVE_THRESHOLD = 4;
const HIT_TOLERANCE_PX = 6;

interface Drag {
  mode: "move" | "resize";
  pointerId: number;
  touch: boolean;
  start: Point;
  /** element hit at pointer-down (move) or the selection (resize) */
  hitId: string | null;
  wasSelected: boolean;
  moved: boolean;
  active: boolean;
}

interface Preview {
  id: string;
  rect: Rect;
  /** new x,y(,w,h) to write on release */
  write: { x: number; y: number; w?: number; h?: number };
}

export interface CanvasProps {
  view: View;
  art: { svg: string; width: number; height: number };
  zoom: number;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onCommit: (id: string, rect: { x: number; y: number; w?: number; h?: number }) => void;
  onLabel: (id: string, label: string) => void;
  peers: Peer[];
  presence: Presence;
  boardRef: RefObject<HTMLDivElement | null>;
  children?: ReactNode;
}

/** IW svg as the base layer, plus an overlay (canvas px x zoom) for selection, drag preview, handle and other people. */
export function Canvas(p: CanvasProps) {
  const { view, zoom, selectedId } = p;
  const drag = useRef<Drag | null>(null);
  const [preview, setPreviewState] = useState<Preview | null>(null);
  const previewRef = useRef<Preview | null>(null);
  const setPreview = (v: Preview | null) => {
    previewRef.current = v;
    setPreviewState(v);
  };
  const [editing, setEditing] = useState<string | null>(null);

  const byId = new Map(view.elements.map((e) => [e.id, e]));
  const selected = selectedId ? byId.get(selectedId) : undefined;

  const point = (e: PointerEvent): Point => {
    const r = p.boardRef.current!.getBoundingClientRect();
    return toCanvas({ x: e.clientX, y: e.clientY }, r, zoom);
  };
  const clientPt = (e: PointerEvent): Point => ({ x: e.clientX, y: e.clientY });

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (editing) return;
    const hit = hitTest(view.elements, point(e), view.size, HIT_TOLERANCE_PX / zoom);
    e.currentTarget.setPointerCapture(e.pointerId);
    const touch = e.pointerType !== "mouse";
    drag.current = {
      mode: "move",
      pointerId: e.pointerId,
      touch,
      start: clientPt(e),
      hitId: hit,
      wasSelected: hit !== null && hit === selectedId,
      moved: false,
      active: false,
    };
    if (!touch && hit && hit !== selectedId) p.onSelect(hit);
  };

  const downHandle = (e: PointerEvent<HTMLDivElement>) => {
    if (!selected) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = {
      mode: "resize",
      pointerId: e.pointerId,
      touch: e.pointerType !== "mouse",
      start: clientPt(e),
      hitId: selected.id,
      wasSelected: true,
      moved: false,
      active: false,
    };
  };

  const move = (e: PointerEvent<HTMLDivElement>) => {
    p.presence.setCursor(point(e));
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const sx = e.clientX - d.start.x;
    const sy = e.clientY - d.start.y;
    if (!d.moved && Math.hypot(sx, sy) < MOVE_THRESHOLD) return;
    d.moved = true;
    const id = d.hitId;
    const el = id ? byId.get(id) : undefined;
    if (!el) return;
    const caps = capabilities(el.type);
    const allowed = d.mode === "resize" ? caps.resize : caps.move && (!d.touch || d.wasSelected);
    if (!allowed) return;
    if (!d.active) {
      d.active = true;
      p.presence.setDragging(el.id);
    }
    const dx = sx / zoom;
    const dy = sy / zoom;
    const base = elementRect(el, view.size);
    if (d.mode === "move") {
      const pos = movedPosition(el, dx, dy);
      const rect = { ...base, x: base.x + (pos.x - el.x), y: base.y + (pos.y - el.y) };
      setPreview({ id: el.id, rect, write: { x: pos.x, y: pos.y } });
    } else {
      const size = resizedSize(el, dx, dy);
      setPreview({ id: el.id, rect: { ...base, ...size }, write: { x: el.x, y: el.y, ...size } });
    }
  };

  const end = (e: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    if (d.active) p.presence.setDragging(null);
    const pv = previewRef.current;
    if (pv && !cancelled && !sameRect(byId.get(pv.id), pv.write)) p.onCommit(pv.id, pv.write);
    setPreview(null);
    if (!d.moved && !cancelled && d.mode === "move") p.onSelect(d.hitId);
  };

  const leave = () => p.presence.setCursor(null);

  const dbl = (e: MouseEvent<HTMLDivElement>) => {
    const r = p.boardRef.current!.getBoundingClientRect();
    const hit = hitTest(view.elements, toCanvas({ x: e.clientX, y: e.clientY }, r, zoom), view.size, HIT_TOLERANCE_PX / zoom);
    const el = hit ? byId.get(hit) : undefined;
    if (el && usesLabel(el)) {
      p.onSelect(el.id);
      setEditing(el.id);
    }
  };

  const editEl = editing ? byId.get(editing) : undefined;
  const selRect = selected ? (preview?.id === selected.id ? preview.rect : elementRect(selected, view.size)) : undefined;

  return (
    <div className="board" ref={p.boardRef} style={{ width: view.size.w * zoom, height: view.size.h * zoom }}>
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
      <div
        className="overlay"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={(e) => end(e, false)}
        onPointerCancel={(e) => end(e, true)}
        onPointerLeave={leave}
        onDoubleClick={dbl}
      >
        <PeerLayer view={view} peers={p.peers} zoom={zoom} />
        {selected && selRect && !preview && (
          <div className="sel" style={box(selRect, zoom)} />
        )}
        {preview && <div className="ghost" style={box(preview.rect, zoom)} />}
        {selected && selRect && capabilities(selected.type).resize && (
          <div
            className="handle"
            style={{ left: (selRect.x + selRect.w) * zoom - 22, top: (selRect.y + selRect.h) * zoom - 22 }}
            onPointerDown={downHandle}
            aria-label="Resize"
            role="separator"
          />
        )}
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
