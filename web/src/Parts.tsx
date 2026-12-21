import { useState } from "react";
import type * as Y from "yjs";
import { createPart, deletePart, renamePart, type PartInfo } from "../../src/model/structure";
import { ACT } from "./icons";
import { Confirm, NameField } from "./Pane";
import { partUse, usedOn } from "./structure";

/** Parts panel: every shared part with where it is used; open, rename, delete, add. */
export function PartsPanel({
  doc,
  origin,
  parts,
  currentPartId,
  onOpen,
}: {
  doc: Y.Doc;
  origin: string;
  parts: PartInfo[];
  currentPartId?: string | undefined;
  onOpen: (partId: string) => void;
}) {
  const [busy, setBusy] = useState<{ id: string; kind: "rename" | "delete" } | null>(null);
  const run = (fn: () => void) => {
    try {
      fn();
    } catch {
      // already gone
    }
  };
  return (
    <div className="parts">
      <p className="hint">A part is drawn once and used on many screens. Edit it here and every screen follows.</p>
      {parts.length === 0 && <p className="nomatch">No parts yet</p>}
      <ul className="part-list" aria-label="Parts">
        {parts.map((p) => {
          const use = partUse(p);
          const mine = busy?.id === p.id ? busy.kind : null;
          return (
            <li key={p.id} className={`part-row${p.id === currentPartId ? " current" : ""}`} data-testid="part-row" data-part={p.id}>
              {mine === "rename" ? (
                <NameField
                  initial={p.name}
                  label="Part name"
                  onSave={(name) => {
                    run(() => renamePart(doc, p.id, name, origin));
                    setBusy(null);
                  }}
                  onCancel={() => setBusy(null)}
                />
              ) : (
                <div className="part-info">
                  <strong>{p.name}</strong>
                  <span className="muted">{usedOn(use.screens)}</span>
                </div>
              )}
              {mine === "delete" ? (
                <Confirm
                  text={
                    use.instances === 0
                      ? `Delete ${p.name}?`
                      : `Delete ${p.name}? ${use.instances} instance${use.instances === 1 ? "" : "s"} on ${use.screens} screen${use.screens === 1 ? "" : "s"} go too.`
                  }
                  yes="Confirm delete"
                  onYes={() => {
                    run(() => deletePart(doc, p.id, origin));
                    setBusy(null);
                  }}
                  onNo={() => setBusy(null)}
                />
              ) : (
                mine === null && (
                  <div className="card-actions">
                    <button type="button" className="btn small" aria-label={`Open part ${p.name}`} onClick={() => onOpen(p.id)}>
                      {ACT.open}
                      Open
                    </button>
                    <button type="button" className="btn small" aria-label={`Rename part ${p.name}`} onClick={() => setBusy({ id: p.id, kind: "rename" })}>
                      {ACT.rename}
                      Rename
                    </button>
                    <button type="button" className="btn small danger" aria-label={`Delete part ${p.name}`} onClick={() => setBusy({ id: p.id, kind: "delete" })}>
                      {ACT.trash}
                      Delete
                    </button>
                  </div>
                )
              )}
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        className="btn wide"
        onClick={() => run(() => createPart(doc, { name: `Part ${parts.length + 1}` }, origin))}
      >
        + Part
      </button>
    </div>
  );
}
