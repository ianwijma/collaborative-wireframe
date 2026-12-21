import { useEffect, useState } from "react";

export type MenuItemId = "board" | "variants" | "parts" | "wf";

interface Item {
  id: MenuItemId | "timeline" | "export" | "share" | "undo";
  label: string;
  /** shown but not usable yet */
  soon?: string;
}

/** Wireframes 05 (desktop) and m4-menu (phone): the single menu. */
export function menuItems(phone: boolean): Item[] {
  const live: Item[] = [
    { id: "board", label: "All screens" },
    { id: "variants", label: "Variants" },
    { id: "parts", label: "Parts" },
    { id: "wf", label: "View .wf" },
  ];
  return phone
    ? [...live, { id: "timeline", label: "Timeline", soon: "Coming in M5" }, { id: "undo", label: "Undo my last change", soon: "Coming in M5" }]
    : [
        ...live,
        { id: "timeline", label: "Timeline", soon: "Coming in M5" },
        { id: "export", label: "Export", soon: "Coming in M5" },
        { id: "share", label: "Share public link", soon: "Coming in M6" },
      ];
}

export function MenuButton({ phone, onPick }: { phone: boolean; onPick: (id: MenuItemId) => void }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <div className="menu-wrap">
      <button
        type="button"
        className="menu"
        aria-label="Menu"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
          <path d="M3 6h18M3 12h18M3 18h18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
      {open && (
        <>
          <div className="menu-scrim" onClick={() => setOpen(false)} />
          <div className="menu-pop" role="menu" aria-label="Menu">
            {menuItems(phone).map((it) => (
              <button
                key={it.id}
                type="button"
                role="menuitem"
                className="menu-item"
                disabled={it.soon !== undefined}
                title={it.soon}
                onClick={() => {
                  setOpen(false);
                  if (!it.soon) onPick(it.id as MenuItemId);
                }}
              >
                {it.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
