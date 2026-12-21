import { useState, type FormEvent } from "react";
import { cleanName, COLORS, MAX_NAME, saveProfile, type Profile } from "./identity";

/** First-open dialog (D68): name + colour. It cannot be skipped. */
export function NamePrompt({ onDone }: { onDone: (p: Profile) => void }) {
  const [name, setName] = useState("");
  const [color, setColor] = useState(COLORS[0]!);
  const valid = cleanName(name) !== undefined;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const p = saveProfile(name, color);
    if (p) onDone(p);
  };

  return (
    <div className="scrim" role="presentation">
      <form className="dialog" role="dialog" aria-modal="true" aria-labelledby="np-title" onSubmit={submit}>
        <h2 id="np-title">Who are you?</h2>
        <label className="field">
          <span>Your name</span>
          <input
            autoFocus
            value={name}
            maxLength={MAX_NAME}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name"
            autoComplete="nickname"
          />
        </label>
        <div className="swatches" role="radiogroup" aria-label="Your colour">
          {COLORS.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={c === color}
              aria-label={`Colour ${c}`}
              className={`swatch${c === color ? " on" : ""}`}
              style={{ background: c }}
              onClick={() => setColor(c)}
            />
          ))}
        </div>
        <button type="submit" className="primary" disabled={!valid}>
          Start
        </button>
      </form>
    </div>
  );
}
