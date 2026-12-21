import { useEffect, useRef, useState } from "react";
import type { Assignee, CommentPlain, RegionRect } from "../../src/model/comments";
import { pinLayout, STATUS_COLOR } from "./comments";
import { elementRect, type Rect } from "./geometry";
import type { GhostMarks } from "./ghost";
import type { View } from "./model";

const box = (r: Rect, zoom: number) => ({
  left: r.x * zoom,
  top: r.y * zoom,
  width: Math.max(r.w * zoom, 2),
  height: Math.max(r.h * zoom, 2),
});

/** Dashed region boxes and numbered pins of the shown screen/variant (wireframe 02), inside the canvas overlay. */
export function CommentLayer({
  comments,
  pins,
  orphaned,
  zoom,
  view,
  selectedId,
  draft,
  onPick,
}: {
  comments: CommentPlain[];
  pins: Map<string, number>;
  orphaned: Set<string>;
  zoom: number;
  view: View;
  selectedId: string | null;
  draft: RegionRect | null;
  onPick: (id: string) => void;
}) {
  const layout = pinLayout(comments, zoom);
  const byId = new Map(view.elements.map((e) => [e.id, e]));
  const picked = comments.find((c) => c.id === selectedId);
  return (
    <>
      {comments.map((c) => (
        <div
          key={`r${c.id}`}
          className={`cregion${c.id === selectedId ? " sel" : ""}${c.status === "resolved" ? " resolved" : ""}`}
          style={{ ...box(c.region, zoom), borderColor: STATUS_COLOR[c.status] }}
        />
      ))}
      {picked &&
        picked.elementIds.map((id) => {
          const el = byId.get(id);
          return el ? <div key={`a${id}`} className="anchor-box" style={box(elementRect(el, view.size), zoom)} /> : null;
        })}
      {draft && <div className="draft" style={box(draft, zoom)} />}
      {comments.map((c) => {
        const at = layout.get(c.id)!;
        return (
          <button
            key={`p${c.id}`}
            type="button"
            className={`pin${c.id === selectedId ? " sel" : ""}${orphaned.has(c.id) ? " orphan" : ""}${c.status === "resolved" ? " resolved" : ""}`}
            style={{ left: at.x - 22, top: at.y - 22, ["--pin" as string]: STATUS_COLOR[c.status] }}
            aria-label={`Comment ${pins.get(c.id) ?? ""}, ${c.status}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onPick(c.id)}
          >
            <span>{pins.get(c.id)}</span>
          </button>
        );
      })}
    </>
  );
}

/** Ghost preview: the changed art at ~45 % over the canvas, plus dashed outlines (orange: changed or added, red: deleted). */
export function GhostLayer({
  art,
  marks,
  zoom,
  margin,
}: {
  art: { svg: string; width: number; height: number };
  marks: GhostMarks;
  zoom: number;
  margin: { x: number; y: number };
}) {
  return (
    <>
      <div
        className="art ghost-art"
        style={{ left: -margin.x * zoom, top: -margin.y * zoom, width: art.width * zoom, height: art.height * zoom }}
        dangerouslySetInnerHTML={{ __html: art.svg }}
      />
      <div className="ghost-marks">
        {marks.changed.map((r, i) => (
          <div key={`c${i}`} className="gmark changed" style={box(r, zoom)} />
        ))}
        {marks.removed.map((r, i) => (
          <div key={`d${i}`} className="gmark removed" style={box(r, zoom)} />
        ))}
      </div>
    </>
  );
}

/** Form position for the desktop popover: right of the region, or left of it when the region is in the right half. */
export function popoverStyle(region: RegionRect, zoom: number, boardW: number): { left: number; top: number } {
  const right = region.x + region.w / 2 > boardW / 2;
  return {
    left: right ? region.x * zoom - 280 - 12 : (region.x + region.w) * zoom + 12,
    top: region.y * zoom,
  };
}

/** "New comment for Claude": textarea, For Claude / For team, Cancel / Post (desktop popover or phone bottom sheet body). */
export function CommentForm({
  onCancel,
  onPost,
}: {
  onCancel: () => void;
  onPost: (body: string, assignee: Assignee) => void;
}) {
  const [body, setBody] = useState("");
  const [assignee, setAssignee] = useState<Assignee>("llm");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const text = body.trim();
  const post = () => text && onPost(text, assignee);
  return (
    <>
      <h2>{assignee === "llm" ? "New comment for Claude" : "New comment for the team"}</h2>
      <textarea
        ref={ref}
        className="comment-text"
        rows={3}
        value={body}
        placeholder="What should change?"
        aria-label="Comment"
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onCancel();
          } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) post();
        }}
      />
      <div className="seg" role="group" aria-label="Who is it for">
        {(["llm", "human"] as const).map((a) => (
          <button key={a} type="button" className={assignee === a ? "on" : ""} aria-pressed={assignee === a} onClick={() => setAssignee(a)}>
            {a === "llm" ? "For Claude" : "For team"}
          </button>
        ))}
      </div>
      <div className="form-row">
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="primary post" disabled={!text} onClick={post}>
          Post
        </button>
      </div>
    </>
  );
}
