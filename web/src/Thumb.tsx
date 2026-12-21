import { useMemo } from "react";
import type { View } from "./model";
import { renderView, useIwReady } from "./render";

/**
 * A view as a small IW svg (board and variants views). The canvas is scaled so it is `height` px tall, but never
 * wider than `maxWidth`. `scale` (px per canvas px) overrides that, so several thumbs can share one scale (Compare).
 */
export function Thumb({
  view,
  height,
  maxWidth,
  scale: fixed,
}: {
  view: View;
  height: number;
  maxWidth: number;
  scale?: number;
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
  const scale = fixed ?? Math.min(height / view.size.h, maxWidth / art.width);
  return (
    <div className="thumb" data-testid="thumb" style={{ width: art.width * scale, height: art.height * scale }}>
      {/* SVG comes from IW's render_svg of our own generated .wf. */}
      <div className="thumb-art" dangerouslySetInnerHTML={{ __html: art.svg }} />
    </div>
  );
}
