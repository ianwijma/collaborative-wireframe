import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Element } from "../../src/model/types";
import { ColorRow, FlagToggles, ICONS, LabelField, NumberSteppers, usesLabel, type EditActions } from "./EditControls";
import type { Rect } from "./geometry";

/** Floating bar (wireframe 01) anchored above the selection, or below when there is no room. */
export function PropertyBar({
  el,
  rect,
  zoom,
  boardRef,
  areaRef,
  actions,
}: {
  el: Element;
  rect: Rect;
  zoom: number;
  boardRef: RefObject<HTMLElement | null>;
  areaRef: RefObject<HTMLElement | null>;
  actions: EditActions;
}) {
  const barRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ above: true, dx: 0 });

  const measure = () => {
    const board = boardRef.current?.getBoundingClientRect();
    const area = areaRef.current?.getBoundingClientRect();
    const bar = barRef.current?.getBoundingClientRect();
    if (!board || !area || !bar) return;
    const top = board.top + rect.y * zoom;
    const above = top - bar.height - 8 >= area.top;
    const left = board.left + rect.x * zoom;
    const dx = Math.min(Math.max(left, area.left + 8), Math.max(area.left + 8, area.right - bar.width - 8)) - left;
    setPos((p) => (p.above === above && Math.abs(p.dx - dx) < 0.5 ? p : { above, dx }));
  };
  useLayoutEffect(measure);
  useEffect(() => {
    const area = areaRef.current;
    area?.addEventListener("scroll", measure);
    window.addEventListener("resize", measure);
    return () => {
      area?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  });

  return (
    <div
      ref={barRef}
      className="propbar"
      role="toolbar"
      aria-label="Element properties"
      style={{
        left: rect.x * zoom + pos.dx,
        top: pos.above ? rect.y * zoom - 8 : (rect.y + rect.h) * zoom + 8,
        transform: pos.above ? "translateY(-100%)" : undefined,
      }}
    >
      {actions.part ? (
        <>
          <span className="part-name" data-testid="part-bar-name">
            Part: {actions.part.name}
          </span>
          <button type="button" className="btn small" onClick={actions.part.open}>
            Edit part
          </button>
        </>
      ) : (
        <>
          {usesLabel(el) && <LabelField key={el.id} el={el} onCommit={actions.setLabel} />}
          <FlagToggles el={el} onFlags={actions.setFlags} />
          <NumberSteppers el={el} onFlags={actions.setFlags} onSize={actions.setSize} />
          <ColorRow el={el} onFlags={actions.setFlags} />
        </>
      )}
      <span className="sep" />
      {!actions.part && (
        <button type="button" className="icon" aria-label="Duplicate" title="Duplicate (Ctrl+D)" onClick={actions.duplicate}>
          {ICONS.duplicate}
        </button>
      )}
      <button type="button" className="icon" aria-label="Layer up" title="Layer up" onClick={() => actions.layer("up")}>
        {ICONS.up}
      </button>
      <button type="button" className="icon" aria-label="Layer down" title="Layer down" onClick={() => actions.layer("down")}>
        {ICONS.down}
      </button>
      <button type="button" className="icon danger" aria-label="Delete" title="Delete" onClick={actions.remove}>
        {ICONS.trash}
      </button>
    </div>
  );
}
