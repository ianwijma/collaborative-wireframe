import { useMemo } from "react";
import { artMargin } from "./Canvas";
import type { Rect } from "./geometry";
import type { View } from "./model";
import { renderView, useIwReady } from "./render";

export interface Outline {
  rect: Rect;
  kind: "added" | "removed" | "changed";
}

/**
 * A view as a small IW svg (board and variants views). The canvas is scaled so it is `height` px tall, but never
 * wider than `maxWidth`. `outlines` (canvas px) are drawn on top (Compare).
 */
export function Thumb({
  view,
  height,
  maxWidth,
  outlines,
}: {
  view: View;
  height: number;
  maxWidth: number;
  outlines?: readonly Outline[];
}) {
  const ready = useIwReady();
  const art = useMemo(() => (ready === true ? renderView(view) : undefined), [ready, view]);
  if (!art || art.kind !== "ok") {
    return (
      <div className="thumb empty" style={{ height }}>
        {art?.kind === "error" ? art.message : typeof ready === "string" ? ready : "Loading"}
      </div>
    );
  }
  const scale = Math.min(height / view.size.h, maxWidth / art.width);
  const m = artMargin(art, view.size);
  return (
    <div className="thumb" data-testid="thumb" style={{ width: art.width * scale, height: art.height * scale }}>
      {/* SVG comes from IW's render_svg of our own generated .wf. */}
      <div className="thumb-art" dangerouslySetInnerHTML={{ __html: art.svg }} />
      {outlines?.map((o, i) => (
        <div
          key={`${o.kind}:${i}`}
          className={`outline ${o.kind}`}
          data-testid={`outline-${o.kind}`}
          style={{
            left: (m.x + o.rect.x) * scale,
            top: (m.y + o.rect.y) * scale,
            width: Math.max(o.rect.w * scale, 4),
            height: Math.max(o.rect.h * scale, 4),
          }}
        />
      ))}
    </div>
  );
}
