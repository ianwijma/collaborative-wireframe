import { useEffect, useState } from "react";
import type { ScreenInfo } from "../../src/model/structure";

const Chevron = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 9l6 6 6-6" />
  </svg>
);

/** Wireframe 08: "<name> - i of n" with a list of screens and "+ Screen". In a part: its name and a way back. */
export function Switcher({
  screens,
  currentId,
  part,
  onPick,
  onAdd,
  onBack,
}: {
  screens: readonly ScreenInfo[];
  currentId: string;
  /** set while a part is open */
  part?: { name: string; backTo: string } | undefined;
  onPick: (screenId: string, variantId: string) => void;
  onAdd: () => void;
  onBack: () => void;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (part) {
    return (
      <div className="switcher part">
        <h1 className="name" data-testid="part-title">
          Part: {part.name}
        </h1>
        <button type="button" className="btn small" aria-label={`Back to ${part.backTo}`} onClick={onBack}>
          Back<span className="back-to"> to {part.backTo}</span>
        </button>
      </div>
    );
  }

  const i = screens.findIndex((s) => s.id === currentId);
  const name = screens[i]?.name ?? "";
  return (
    <div className="switcher">
      <button
        type="button"
        className="switch-btn"
        aria-label="Screens"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="screen-switcher"
        onClick={() => setOpen((o) => !o)}
      >
        <span className="switch-text">{screens.length === 0 ? "" : `${name} - ${i + 1} of ${screens.length}`}</span>
        <Chevron />
      </button>
      {open && (
        <>
          <div className="menu-scrim" onClick={() => setOpen(false)} />
          <div className="menu-pop switch-pop" role="menu" aria-label="Screens">
            {screens.map((s) => (
              <button
                key={s.id}
                type="button"
                role="menuitem"
                className={`menu-item${s.id === currentId ? " current" : ""}`}
                aria-current={s.id === currentId ? "true" : undefined}
                onClick={() => {
                  setOpen(false);
                  onPick(s.id, s.main);
                }}
              >
                {s.name}
              </button>
            ))}
            <div className="menu-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => {
                setOpen(false);
                onAdd();
              }}
            >
              + Screen
            </button>
          </div>
        </>
      )}
    </div>
  );
}
