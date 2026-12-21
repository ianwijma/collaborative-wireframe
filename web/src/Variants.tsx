import { useMemo, useState } from "react";
import type * as Y from "yjs";
import { createVariant, listScreens, pickVariants, renameVariant } from "../../src/model/structure";
import { ACT } from "./icons";
import { readView, useDocTick } from "./model";
import { Confirm, NameField } from "./Pane";
import { toggleTick, variantLetter, variantTitle } from "./structure";
import { Thumb } from "./Thumb";

/** Wireframe 03 (D85, D88): one column per variant with a checkbox, one Pick button, and a two-variant Compare. */
export function Variants({
  doc,
  origin,
  screenId,
  phone,
  onPick,
}: {
  doc: Y.Doc;
  origin: string;
  screenId: string;
  phone: boolean;
  /** after `Pick`: the first ticked variant is main now; open it */
  onPick: (variantId: string) => void;
}) {
  const tick = useDocTick(doc);
  const screen = useMemo(() => listScreens(doc).find((s) => s.id === screenId), [doc, tick, screenId]);
  const views = useMemo(
    () => new Map((screen?.variants ?? []).map((v) => [v.id, readView(doc, { screen: screenId, variant: v.id })])),
    [doc, screen, screenId],
  );
  const [ticks, setTicks] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [compare, setCompare] = useState<[string, string] | null>(null);
  if (!screen) return <p className="note">This screen is gone.</p>;

  const run = (fn: () => void) => {
    try {
      fn();
    } catch {
      // someone else changed the structure first; the columns refresh on their own
    }
  };
  const ids = screen.variants.map((v) => v.id);
  // a variant someone else deleted leaves the lists
  const ticked = ticks.filter((t) => ids.includes(t));
  const doomed = ids.length - ticked.length;
  const letterOf = (id: string) => variantLetter(ids.indexOf(id));
  const titleOf = (id: string) => {
    const v = screen.variants.find((x) => x.id === id);
    return v ? variantTitle(letterOf(id), v.name) : "";
  };

  // Read the live doc at the moment of the click (a variant may have come or gone since the last render) and pass the exact
  // list to keep; every other variant is deleted (D85). Only a pick that worked clears the ticks and opens the new main.
  const doPick = () => {
    const live = listScreens(doc).find((s) => s.id === screenId);
    const liveIds = new Set((live?.variants ?? []).map((v) => v.id));
    const keep = ticks.filter((t) => liveIds.has(t));
    setConfirm(false);
    if (keep.length === 0) {
      setError("None of the ticked variants exist any more. Tick again.");
      return;
    }
    try {
      pickVariants(doc, screenId, keep, origin);
    } catch (e) {
      setError(`Pick failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    setError(null);
    setTicks([]);
    onPick(keep[0]!);
  };

  const pair = compare && ids.includes(compare[0]) && ids.includes(compare[1]) ? compare : null;
  const startCompare = () => {
    const other = ids.find((id) => id !== screen.main);
    setCompare(compare ? null : other ? [screen.main, other] : null);
  };
  // one scale for both: the larger canvas fits the box, the smaller one is drawn at the same scale
  const boxH = phone ? 300 : 400;
  const boxW = phone ? 160 : 360;
  const cmpViews = pair ? pair.map((id) => views.get(id)) : [];
  const cmpScale =
    cmpViews.length === 2 && cmpViews[0] && cmpViews[1]
      ? Math.min(boxH / Math.max(cmpViews[0].size.h, cmpViews[1].size.h), boxW / Math.max(cmpViews[0].size.w, cmpViews[1].size.w))
      : 1;

  return (
    <div className="variants" data-testid="variants-view">
      <div className="variants-top">
        <p className="hint">The first one you tick becomes main. Unticked variants are deleted.</p>
        <button type="button" className="btn small" onClick={() => run(() => createVariant(doc, screenId, screen.main, {}, origin))}>
          + Variant
        </button>
      </div>
      <ul className={`var-cols${phone ? " snap" : ""}`} aria-label="Variants">
        {screen.variants.map((v, i) => {
          const letter = variantLetter(i);
          const isMain = v.id === screen.main;
          const view = views.get(v.id);
          const at = ticked.indexOf(v.id);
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
              <div className="var-art">{view && <Thumb view={view} height={phone ? 340 : 400} maxWidth={phone ? 300 : 360} />}</div>
              <label className="var-tick">
                <input
                  type="checkbox"
                  checked={at >= 0}
                  aria-label={`Keep ${letter}`}
                  onChange={() => {
                    setConfirm(false);
                    setError(null);
                    setTicks(toggleTick(ticked, v.id));
                  }}
                />
                <span data-testid="tick-note">{at < 0 ? "Keep" : at === 0 ? "Keep - will be main" : "Keep - stays a variant"}</span>
              </label>
              {renaming === v.id ? (
                <NameField
                  initial={v.name}
                  label="Variant name"
                  onSave={(name) => {
                    run(() => renameVariant(doc, screenId, v.id, name, origin));
                    setRenaming(null);
                  }}
                  onCancel={() => setRenaming(null)}
                />
              ) : (
                <div className="card-actions">
                  <button type="button" className="btn small" aria-label={`Rename ${letter}`} onClick={() => setRenaming(v.id)}>
                    {ACT.rename}
                    Rename
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {error && (
        <p className="note" role="alert" data-testid="pick-error">
          {error}
        </p>
      )}
      {confirm ? (
        <Confirm
          text={`Delete ${doomed} variant${doomed === 1 ? "" : "s"}?`}
          yes="Confirm delete"
          onYes={doPick}
          onNo={() => setConfirm(false)}
        />
      ) : (
        <div className="variants-actions">
          <button
            type="button"
            className="primary pick"
            disabled={ticked.length === 0}
            onClick={() => (doomed > 0 ? setConfirm(true) : doPick())}
          >
            Pick
          </button>
          <button type="button" className={`btn${compare ? " on" : ""}`} aria-pressed={compare !== null} disabled={ids.length < 2} onClick={startCompare}>
            Compare
          </button>
        </div>
      )}
      {pair && (
        <section className="compare" aria-label="Compare" data-testid="compare">
          <div className="compare-pick">
            {([0, 1] as const).map((side) => (
              <label key={side}>
                {side === 0 ? "Left" : "Right"}
                <select
                  value={pair[side]}
                  aria-label={side === 0 ? "Compare left" : "Compare right"}
                  onChange={(e) => setCompare(side === 0 ? [e.target.value, pair[1]] : [pair[0], e.target.value])}
                >
                  {ids.map((id) => (
                    <option key={id} value={id}>
                      {titleOf(id)}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <div className="compare-art">
            {pair.map((id, side) => {
              const view = views.get(id);
              return (
                <figure key={side} className="compare-side" data-testid="compare-side" data-variant={id}>
                  <figcaption>{titleOf(id)}</figcaption>
                  <div className="var-art">{view && <Thumb view={view} height={boxH} maxWidth={boxW} scale={cmpScale} />}</div>
                </figure>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
