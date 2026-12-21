import { useState } from "react";
import { pickerGroups, pickerName } from "./picker";

const SearchIcon = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <circle cx="10.5" cy="10.5" r="6" fill="none" stroke="currentColor" strokeWidth="2" />
    <path d="M15 15l5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/** Search field + grouped type list (desktop panel) or grouped 3-column grid (phone sheet). Click/tap adds. */
export function ElementPicker({
  layout,
  hint,
  onAdd,
  parts,
  onAddPart,
}: {
  layout: "list" | "grid";
  hint: string;
  onAdd: (type: string) => void;
  /** shared parts to insert as instances (a Parts group at the end); omit inside a part (no nesting) */
  parts?: readonly { id: string; name: string }[];
  onAddPart?: (partId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const groups = pickerGroups(query);
  const q = query.trim().toLowerCase();
  const shownParts = (parts ?? []).filter((p) => !q || p.name.toLowerCase().includes(q) || "part".includes(q));
  return (
    <div className={`picker ${layout}`}>
      <label className="search">
        <SearchIcon />
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search"
          aria-label="Search elements"
        />
      </label>
      <div className="groups">
        {groups.map((g) => (
          <section key={g.title} className="group" aria-label={g.title}>
            <h3>{g.title}</h3>
            <ul className="types">
              {g.types.map((t) => (
                <li key={t}>
                  <button type="button" className="type" onClick={() => onAdd(t)}>
                    {pickerName(t)}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {shownParts.length > 0 && onAddPart && (
          <section className="group" aria-label="Parts">
            <h3>Parts</h3>
            <ul className="types">
              {shownParts.map((p) => (
                <li key={p.id}>
                  <button type="button" className="type" data-testid="insert-part" data-part={p.id} onClick={() => onAddPart(p.id)}>
                    {p.name}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        {groups.length === 0 && shownParts.length === 0 && <p className="nomatch">No match</p>}
      </div>
      <p className="hint">{hint}</p>
    </div>
  );
}
