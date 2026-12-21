import { useMemo, useState } from "react";
import type * as Y from "yjs";
import { deleteScreen, duplicateScreen, listScreens, renameScreen, reorderScreen } from "../../src/model/structure";
import { readView, useDocTick } from "./model";
import { Confirm, NameField } from "./Pane";
import { ACT } from "./icons";
import { moveBefore } from "./structure";
import { Thumb } from "./Thumb";

type Busy = { id: string; kind: "rename" | "delete" } | null;

/** §9 board: every screen side by side in `order`, main variant, each at its own canvas size scaled to one height. */
export function Board({
  doc,
  origin,
  currentId,
  phone,
  onOpen,
  onAdd,
}: {
  doc: Y.Doc;
  origin: string;
  currentId: string;
  phone: boolean;
  onOpen: (screenId: string, variantId: string) => void;
  onAdd: () => void;
}) {
  const tick = useDocTick(doc);
  const screens = useMemo(() => listScreens(doc), [doc, tick]);
  const views = useMemo(
    () => new Map(screens.map((s) => [s.id, readView(doc, { screen: s.id, variant: s.main })])),
    [doc, screens],
  );
  const [busy, setBusy] = useState<Busy>(null);
  const ids = screens.map((s) => s.id);
  const run = (fn: () => void) => {
    try {
      fn();
    } catch {
      // the screen is gone or it was the last one: the list refreshes on its own
    }
  };

  return (
    <ul className="board-cards" aria-label="Screens">
      {screens.map((s) => {
        const view = views.get(s.id);
        const mine = busy?.id === s.id ? busy.kind : null;
        const left = moveBefore(ids, s.id, -1);
        const right = moveBefore(ids, s.id, 1);
        return (
          <li key={s.id}>
            <article
              className={`card${s.id === currentId ? " current" : ""}`}
              aria-label={s.name}
              aria-current={s.id === currentId ? "true" : undefined}
              data-testid="board-card"
              data-screen={s.id}
            >
              {/* the Open button below is the accessible way in; this is a bigger target for the pointer */}
              <div className="card-art" aria-hidden="true" onClick={() => onOpen(s.id, s.main)}>
                {view && <Thumb view={view} height={phone ? 300 : 340} maxWidth={phone ? 260 : 320} />}
              </div>
              {mine === "rename" ? (
                <NameField
                  initial={s.name}
                  label="Screen name"
                  onSave={(name) => {
                    run(() => renameScreen(doc, s.id, name, origin));
                    setBusy(null);
                  }}
                  onCancel={() => setBusy(null)}
                />
              ) : (
                <h3 className="card-name">{s.name}</h3>
              )}
              {mine === "delete" ? (
                <Confirm
                  text={`Delete ${s.name}?`}
                  yes="Confirm delete"
                  onYes={() => {
                    run(() => deleteScreen(doc, s.id, origin));
                    setBusy(null);
                  }}
                  onNo={() => setBusy(null)}
                />
              ) : (
                mine === null && (
                  <div className="card-actions">
                    <button type="button" className="btn small" onClick={() => onOpen(s.id, s.main)}>
                      {ACT.open}
                      Open
                    </button>
                    <button type="button" className="btn small" onClick={() => setBusy({ id: s.id, kind: "rename" })}>
                      {ACT.rename}
                      Rename
                    </button>
                    <button type="button" className="btn small" onClick={() => run(() => duplicateScreen(doc, s.id, origin))}>
                      {ACT.duplicate}
                      Duplicate
                    </button>
                    <button
                      type="button"
                      className="btn small danger"
                      disabled={screens.length <= 1}
                      title={screens.length <= 1 ? "The last screen cannot be deleted" : undefined}
                      onClick={() => setBusy({ id: s.id, kind: "delete" })}
                    >
                      {ACT.trash}
                      Delete
                    </button>
                    <button
                      type="button"
                      className="btn small"
                      aria-label="Move left"
                      title="Move left"
                      disabled={!left}
                      onClick={() => left && run(() => reorderScreen(doc, s.id, left.before, origin))}
                    >
                      {ACT.left}
                    </button>
                    <button
                      type="button"
                      className="btn small"
                      aria-label="Move right"
                      title="Move right"
                      disabled={!right}
                      onClick={() => right && run(() => reorderScreen(doc, s.id, right.before, origin))}
                    >
                      {ACT.right}
                    </button>
                  </div>
                )
              )}
            </article>
          </li>
        );
      })}
      <li>
        <button type="button" className="card add" data-testid="board-add" aria-label="Add screen" onClick={onAdd}>
          + Screen
        </button>
      </li>
    </ul>
  );
}
