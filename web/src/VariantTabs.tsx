import type { ScreenInfo } from "../../src/model/structure";
import { variantLetter, variantTitle } from "./structure";

/** Tab strip above the canvas when a screen has two or more variants (spec 8). The main tab is marked. */
export function VariantTabs({
  screen,
  currentId,
  onPick,
  onAdd,
}: {
  screen: ScreenInfo;
  currentId: string;
  onPick: (variantId: string) => void;
  /** `+ Variant`: a copy of the current variant */
  onAdd: () => void;
}) {
  return (
    <div className="vtabs" role="tablist" aria-label="Variants">
      {screen.variants.map((v, i) => {
        const letter = variantLetter(i);
        const on = v.id === currentId;
        return (
          <button
            key={v.id}
            type="button"
            role="tab"
            className={`vtab${on ? " on" : ""}`}
            aria-selected={on}
            data-variant={v.id}
            data-letter={letter}
            onClick={() => onPick(v.id)}
          >
            {variantTitle(letter, v.name)}
            {v.id === screen.main && <span className="badge">main</span>}
            {v.recommended && <span className="badge prefers">Claude prefers</span>}
          </button>
        );
      })}
      <button type="button" className="vtab add" aria-label="Add variant" onClick={onAdd}>
        + Variant
      </button>
    </div>
  );
}
