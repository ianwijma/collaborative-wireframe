import { useEffect, useState } from "react";

export type MenuItemId = "board" | "variants" | "parts" | "wf" | "timeline" | "export" | "undo" | "share" | "phone";

interface Item {
  id: MenuItemId;
  label: string;
}

/** Wireframes 05 (desktop) and m4-menu (phone): the single menu (D89, M5: Timeline, Undo, Export are live). */
export function menuItems(phone: boolean): Item[] {
  const live: Item[] = [
    { id: "board", label: "All screens" },
    { id: "variants", label: "Variants" },
    { id: "parts", label: "Parts" },
    { id: "wf", label: "View .wf" },
    { id: "timeline", label: "Timeline" },
  ];
  return phone
    ? [...live, { id: "undo", label: "Undo my last change" }, { id: "export", label: "Export" }, { id: "share", label: "Share public link" }]
    : [...live, { id: "export", label: "Export" }, { id: "phone", label: "Open on phone" }, { id: "share", label: "Share public link" }];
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
                onClick={() => {
                  setOpen(false);
                  onPick(it.id);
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
