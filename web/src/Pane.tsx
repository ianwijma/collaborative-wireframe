import type { ReactNode } from "react";

const CloseIcon = () => (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);

/**
 * A panel the menu opens. Phone: full-height bottom sheet. Desktop: `main` covers the canvas area (board,
 * variants), `side` is a right-hand column (.wf, parts).
 */
export function Pane({
  kind,
  phone,
  title,
  label,
  badge,
  onClose,
  children,
}: {
  kind: "main" | "side";
  phone: boolean;
  title: string;
  /** accessible name of the dialog/region */
  label: string;
  badge?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const head = (
    <header className="pane-head">
      <h2>{title}</h2>
      {badge && <span className="badge dark">{badge}</span>}
      <span className="grow" />
      <button type="button" className="icon" aria-label="Close" title="Close" onClick={onClose}>
        <CloseIcon />
      </button>
    </header>
  );
  if (phone) {
    return (
      <>
        <div className="backdrop" onClick={onClose} />
        <section className="sheet full" role="dialog" aria-label={label}>
          <div className="grab" aria-hidden="true" />
          {head}
          <div className="pane-body">{children}</div>
        </section>
      </>
    );
  }
  if (kind === "side") {
    return (
      <aside className="panel side" role="region" aria-label={label}>
        {head}
        <div className="pane-body">{children}</div>
      </aside>
    );
  }
  return (
    <section className="pane" role="region" aria-label={label}>
      {head}
      <div className="pane-body">{children}</div>
    </section>
  );
}

/** Small inline confirm: replaces the row it is in. */
export function Confirm({
  text,
  yes,
  onYes,
  onNo,
}: {
  text: string;
  yes: string;
  onYes: () => void;
  onNo: () => void;
}) {
  return (
    <div className="confirm" role="alertdialog" aria-label={text}>
      <p>{text}</p>
      <div className="row2">
        <button type="button" className="btn danger" onClick={onYes}>
          {yes}
        </button>
        <button type="button" className="btn" onClick={onNo}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Inline rename field: Enter saves, Escape cancels. */
export function NameField({
  initial,
  label,
  onSave,
  onCancel,
}: {
  initial: string;
  label: string;
  onSave: (name: string) => void;
  onCancel: () => void;
}) {
  const save = (el: HTMLInputElement | null) => {
    const v = el?.value.trim() ?? "";
    if (v !== "") onSave(v);
    else onCancel();
  };
  return (
    <form
      className="name-field"
      onSubmit={(e) => {
        e.preventDefault();
        save(e.currentTarget.elements.namedItem("name") as HTMLInputElement | null);
      }}
    >
      <input
        name="name"
        className="label-input wide"
        defaultValue={initial}
        aria-label={label}
        autoFocus
        onFocus={(e) => e.currentTarget.select()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onCancel();
          }
        }}
      />
      <button type="submit" className="btn">
        Save
      </button>
      <button type="button" className="btn" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}
