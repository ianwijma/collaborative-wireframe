import { useState } from "react";
import { pickerName, pickerTypes } from "./picker";

const SearchIcon = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <circle cx="10.5" cy="10.5" r="6" fill="none" stroke="currentColor" strokeWidth="2" />
    <path d="M15 15l5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

/** Search field + type list (desktop panel) or 3-column grid (phone sheet). Click/tap adds. */
export function ElementPicker({
  layout,
  hint,
  onAdd,
}: {
  layout: "list" | "grid";
  hint: string;
  onAdd: (type: string) => void;
}) {
  const [query, setQuery] = useState("");
  const types = pickerTypes(query);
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
      <ul className="types">
        {types.map((t) => (
          <li key={t}>
            <button type="button" className="type" onClick={() => onAdd(t)}>
              {pickerName(t)}
            </button>
          </li>
        ))}
        {types.length === 0 && <li className="nomatch">No match</li>}
      </ul>
      <p className="hint">{hint}</p>
    </div>
  );
}
