import { useEffect, useState } from "react";
import type { ScreenInfo } from "../../src/model/structure";
import { Confirm, NameField } from "./Pane";
import { ACT } from "./icons";
import { moveBefore } from "./structure";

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
  onRename,
  onDuplicate,
  onMove,
  onDelete,
}: {
  screens: readonly ScreenInfo[];
  currentId: string;
  /** set while a part is open */
  part?: { name: string; backTo: string } | undefined;
  onPick: (screenId: string, variantId: string) => void;
  onAdd: () => void;
  onBack: () => void;
  /** D90: the ⋯ menu of a row */
  onRename: (screenId: string, name: string) => void;
  onDuplicate: (screenId: string) => void;
  /** move before `beforeId` (`null` = last) */
  onMove: (screenId: string, beforeId: string | null) => void;
  onDelete: (screenId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState<{ id: string; kind: "menu" | "rename" | "delete" } | null>(null);
  const ids = screens.map((s) => s.id);
  useEffect(() => {
    if (!open) setMore(null);
  }, [open]);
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
            {screens.map((s) => {
              const mine = more?.id === s.id ? more.kind : null;
              const up = moveBefore(ids, s.id, -1);
              const down = moveBefore(ids, s.id, 1);
              const done = () => setMore(null);
              return (
                <div key={s.id} role="none" data-testid="switch-row">
                  <div className="switch-row" role="none">
                    <button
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
                    <button
                      type="button"
                      className="switch-more"
                      aria-label={`More for ${s.name}`}
                      aria-haspopup="menu"
                      aria-expanded={mine !== null}
                      onClick={() => setMore(mine !== null ? null : { id: s.id, kind: "menu" })}
                    >
                      ⋯
                    </button>
                  </div>
                  {mine === "menu" && (
                    <div className="switch-sub" role="menu" aria-label={`Actions for ${s.name}`}>
                      <button type="button" role="menuitem" className="menu-item" onClick={() => setMore({ id: s.id, kind: "rename" })}>
                        {ACT.rename}
                        Rename
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        onClick={() => {
                          onDuplicate(s.id);
                          done();
                        }}
                      >
                        {ACT.duplicate}
                        Duplicate
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        disabled={!up}
                        onClick={() => {
                          if (up) onMove(s.id, up.before);
                          done();
                        }}
                      >
                        {ACT.up}
                        Move up
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        disabled={!down}
                        onClick={() => {
                          if (down) onMove(s.id, down.before);
                          done();
                        }}
                      >
                        {ACT.down}
                        Move down
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="menu-item danger"
                        disabled={screens.length <= 1}
                        title={screens.length <= 1 ? "The last screen cannot be deleted" : undefined}
                        onClick={() => setMore({ id: s.id, kind: "delete" })}
                      >
                        {ACT.trash}
                        Delete
                      </button>
                    </div>
                  )}
                  {mine === "rename" && (
                    <div className="switch-sub">
                      <NameField
                        initial={s.name}
                        label="Screen name"
                        onSave={(name) => {
                          onRename(s.id, name);
                          done();
                        }}
                        onCancel={done}
                      />
                    </div>
                  )}
                  {mine === "delete" && (
                    <div className="switch-sub">
                      <Confirm
                        text={`Delete ${s.name}?`}
                        yes="Confirm delete"
                        onYes={() => {
                          onDelete(s.id);
                          done();
                        }}
                        onNo={done}
                      />
                    </div>
                  )}
                </div>
              );
            })}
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
