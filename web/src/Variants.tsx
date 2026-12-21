import { useMemo, useState } from "react";
import type * as Y from "yjs";
import {
  createVariant,
  deleteVariant,
  listScreens,
  promoteVariant,
  renameVariant,
  variantToScreen,
} from "../../src/model/structure";
import { elementRect } from "./geometry";
import { readView, useDocTick } from "./model";
import { Confirm, NameField } from "./Pane";
import { compareElements, variantLetter, variantTitle } from "./structure";
import { Thumb, type Outline } from "./Thumb";

/** Wireframe 03: one column per variant, Pick, Compare, Keep all as screens, Discard all. */
export function Variants({
  doc,
  origin,
  screenId,
  phone,
  onPick,
  onKeepAll,
  onDiscarded,
}: {
  doc: Y.Doc;
  origin: string;
  screenId: string;
  phone: boolean;
  /** after `Pick`: the variant is main now; open it */
  onPick: (variantId: string) => void;
  onKeepAll: () => void;
  onDiscarded: () => void;
}) {
  const tick = useDocTick(doc);
  const screen = useMemo(() => listScreens(doc).find((s) => s.id === screenId), [doc, tick, screenId]);
  const views = useMemo(
    () => new Map((screen?.variants ?? []).map((v) => [v.id, readView(doc, { screen: screenId, variant: v.id })])),
    [doc, screen, screenId],
  );
  const [compare, setCompare] = useState(false);
  const [busy, setBusy] = useState<{ id: string; kind: "rename" | "delete" } | "discard" | null>(null);
  if (!screen) return <p className="note">This screen is gone.</p>;

  const run = (fn: () => void) => {
    try {
      fn();
    } catch {
      // someone else changed the structure first; the columns refresh on their own
    }
  };
  const others = screen.variants.filter((v) => v.id !== screen.main);
  const mainView = views.get(screen.main);

  const outlines = (vid: string): Outline[] => {
    const v = views.get(vid);
    if (!compare || !v || !mainView || vid === screen.main) return [];
    const d = compareElements(mainView.elements, v.elements);
    const mine = new Map(v.elements.map((e) => [e.id, e]));
    const base = new Map(mainView.elements.map((e) => [e.id, e]));
    return [
      ...d.added.map((id): Outline => ({ kind: "added", rect: elementRect(mine.get(id)!, v.size) })),
      ...d.changed.map((id): Outline => ({ kind: "changed", rect: elementRect(mine.get(id)!, v.size) })),
      ...d.removed.map((id): Outline => ({ kind: "removed", rect: elementRect(base.get(id)!, mainView.size) })),
    ];
  };

  return (
    <div className="variants" data-testid="variants-view">
      <div className="variants-top">
        <p className="hint">One column per variant. Compare shows what differs from the main variant.</p>
        <button
          type="button"
          className="btn small"
          onClick={() => run(() => createVariant(doc, screenId, screen.main, {}, origin))}
        >
          + Variant
        </button>
      </div>
      <ul className={`var-cols${phone ? " snap" : ""}`} aria-label="Variants">
        {screen.variants.map((v, i) => {
          const letter = variantLetter(i);
          const isMain = v.id === screen.main;
          const view = views.get(v.id);
          const mine = busy && busy !== "discard" && busy.id === v.id ? busy.kind : null;
          return (
            <li key={v.id} className="var-col" data-testid="variant-col" data-variant={v.id} data-letter={letter}>
              <div className="var-head">
                <h4>{variantTitle(letter, v.name)}</h4>
                {v.recommended && (
                  <span className="badge prefers" data-testid="badge-prefers">
                    Claude prefers
                  </span>
                )}
                {isMain && (
                  <span className="badge" data-testid="badge-main">
                    main
                  </span>
                )}
              </div>
              <div className="var-art">
                {view && <Thumb view={view} height={phone ? 340 : 400} maxWidth={phone ? 300 : 360} outlines={outlines(v.id)} />}
              </div>
              <button
                type="button"
                className="primary pick"
                onClick={() => {
                  run(() => promoteVariant(doc, screenId, v.id, origin));
                  onPick(v.id);
                }}
              >
                Pick {letter}
              </button>
              {mine === "rename" ? (
                <NameField
                  initial={v.name}
                  label="Variant name"
                  onSave={(name) => {
                    run(() => renameVariant(doc, screenId, v.id, name, origin));
                    setBusy(null);
                  }}
                  onCancel={() => setBusy(null)}
                />
              ) : mine === "delete" ? (
                <Confirm
                  text={`Delete variant ${letter}?`}
                  yes="Confirm delete"
                  onYes={() => {
                    run(() => deleteVariant(doc, screenId, v.id, origin));
                    setBusy(null);
                  }}
                  onNo={() => setBusy(null)}
                />
              ) : (
                <div className="card-actions">
                  <button
                    type="button"
                    className="btn small"
                    aria-label={`Rename ${letter}`}
                    onClick={() => setBusy({ id: v.id, kind: "rename" })}
                  >
                    Rename
                  </button>
                  {!isMain && (
                    <button
                      type="button"
                      className="btn small danger"
                      aria-label={`Delete ${letter}`}
                      onClick={() => setBusy({ id: v.id, kind: "delete" })}
                    >
                      Delete
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <p className="hint">Picking makes it the main variant. The others stay as variants.</p>
      {busy === "discard" ? (
        <Confirm
          text={`Delete ${others.length} variant${others.length === 1 ? "" : "s"} and keep only the main one?`}
          yes="Confirm discard"
          onYes={() => {
            for (const v of others) run(() => deleteVariant(doc, screenId, v.id, origin));
            setBusy(null);
            onDiscarded();
          }}
          onNo={() => setBusy(null)}
        />
      ) : (
        <div className="variants-actions">
          <button
            type="button"
            className={`btn${compare ? " on" : ""}`}
            aria-pressed={compare}
            disabled={others.length === 0}
            onClick={() => setCompare((c) => !c)}
          >
            Compare
          </button>
          <button
            type="button"
            className="btn"
            disabled={others.length === 0}
            onClick={() => {
              for (const v of others) run(() => variantToScreen(doc, screenId, v.id, origin));
              onKeepAll();
            }}
          >
            Keep all as screens
          </button>
          <button type="button" className="btn danger" disabled={others.length === 0} onClick={() => setBusy("discard")}>
            Discard all
          </button>
        </div>
      )}
      {compare && (
        <p className="legend" aria-label="Compare legend">
          <span className="key added" /> added <span className="key changed" /> changed <span className="key removed" /> removed (compared to main)
        </p>
      )}
    </div>
  );
}
