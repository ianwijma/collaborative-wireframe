import type { Element } from "../../src/model/types";
import { layerRows } from "./picker";

/** D73: all elements in paint order, top first. Tapping one selects it (the only way to reach dim and blur). */
export function LayerList({
  elements,
  selectedId,
  onPick,
}: {
  elements: readonly Element[];
  selectedId: string | null;
  onPick: (id: string) => void;
}) {
  const rows = layerRows(elements);
  return (
    <div className="layers" role="dialog" aria-label="Layers">
      {rows.length === 0 && <p className="nomatch">No elements yet</p>}
      <ul>
        {rows.map((r) => (
          <li key={r.id}>
            <button type="button" className={r.id === selectedId ? "on" : ""} aria-pressed={r.id === selectedId} onClick={() => onPick(r.id)}>
              <strong>{r.name}</strong>
              {r.label && <span>{r.label}</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
