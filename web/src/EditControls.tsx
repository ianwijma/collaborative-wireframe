import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { getEntry } from "../../src/catalog/catalog";
import type { Element } from "../../src/model/types";
import {
  booleanFlags,
  colorFlags,
  COLOR_NAMES,
  currentColor,
  currentSize,
  FLAG_LABELS,
  getNum,
  hasSize,
  numericFlags,
  setColorFlag,
  setNum,
  stepNum,
  stepSize,
  toggleFlag,
} from "./flags";

export interface EditActions {
  setLabel(id: string, label: string): void;
  setSize(size: number): void;
  setFlags(flags: string[]): void;
  duplicate(): void;
  layer(dir: "up" | "down"): void;
  remove(): void;
  /** set when the selection is a part instance: its part's name and a way to open the part */
  part?: { name: string; open(): void };
}

const svg = (d: ReactNode) => (
  <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    {d}
  </svg>
);

export const ICONS = {
  duplicate: svg(
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V6a2 2 0 0 1 2-2h8" />
    </>,
  ),
  up: svg(<path d="M12 19V5M6 11l6-6 6 6" />),
  down: svg(<path d="M12 5v14M6 13l6 6 6-6" />),
  trash: svg(<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />),
};

/** Label field: commits on Enter or blur; follows remote changes while not focused. */
export function LabelField({ el, onCommit, className }: { el: Element; onCommit: (id: string, s: string) => void; className?: string }) {
  const label = el.props.label ?? "";
  const [v, setV] = useState(label);
  const ref = useRef<HTMLInputElement>(null);
  const cancel = useRef(false);
  /** the element this edit started on (captured at focus) */
  const target = useRef(el.id);
  useEffect(() => {
    if (document.activeElement !== ref.current) setV(label);
  }, [label, el.id]);
  const commit = () => {
    if (cancel.current) {
      cancel.current = false;
      return;
    }
    if (v !== label) onCommit(target.current, v);
  };
  return (
    <input
      ref={ref}
      className={className ?? "label-input"}
      value={v}
      placeholder="Label"
      aria-label="Label"
      onFocus={() => {
        target.current = el.id;
        cancel.current = false;
      }}
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          ref.current?.blur();
        } else if (e.key === "Escape") {
          cancel.current = true;
          setV(label);
          ref.current?.blur();
        }
      }}
    />
  );
}

export function FlagToggles({ el, onFlags }: { el: Element; onFlags: (f: string[]) => void }) {
  const flags = booleanFlags(el.type);
  if (flags.length === 0) return null;
  return (
    <div className="flags" role="group" aria-label="Flags">
      {flags.map((f) => {
        const on = el.props.flags.includes(f);
        return (
          <button
            key={f}
            type="button"
            className={`toggle${on ? " on" : ""}`}
            aria-pressed={on}
            onClick={() => onFlags(toggleFlag(el.props.flags, f))}
          >
            {FLAG_LABELS[f] ?? f}
          </button>
        );
      })}
    </div>
  );
}

/** Number stepper: -, value, + (44 px each). `value` null shows "off". */
export function Stepper({
  label,
  value,
  onStep,
}: {
  label: string;
  value: number | null;
  onStep: (dir: 1 | -1) => void;
}) {
  return (
    <div className="stepper" role="group" aria-label={label}>
      <span className="stepper-label">{label}</span>
      <button type="button" aria-label={`Decrease ${label.toLowerCase()}`} onClick={() => onStep(-1)}>
        &minus;
      </button>
      <output aria-label={`${label} value`}>{value === null ? "off" : value}</output>
      <button type="button" aria-label={`Increase ${label.toLowerCase()}`} onClick={() => onStep(1)}>
        +
      </button>
    </div>
  );
}

/** Steppers for the numeric flags of the type (radius, count, percent) and the text size (D75). */
export function NumberSteppers({
  el,
  onFlags,
  onSize,
}: {
  el: Element;
  onFlags: (f: string[]) => void;
  onSize: (n: number) => void;
}) {
  const specs = numericFlags(el.type);
  const sized = hasSize(el.type);
  if (specs.length === 0 && !sized) return null;
  return (
    <div className="steppers">
      {specs.map((s) => (
        <Stepper
          key={s.key}
          label={s.label}
          value={getNum(el.props.flags, s.key)}
          onStep={(dir) => onFlags(setNum(el.props.flags, s.key, stepNum(s, getNum(el.props.flags, s.key), dir)))}
        />
      ))}
      {sized && (
        <Stepper
          label="Size"
          value={currentSize(el.type, el.props.size)}
          onStep={(dir) => onSize(stepSize(currentSize(el.type, el.props.size), dir))}
        />
      )}
    </div>
  );
}

export function ColorRow({ el, onFlags }: { el: Element; onFlags: (f: string[]) => void }) {
  const colors = colorFlags(el.type);
  if (colors.length === 0) return null;
  const cur = currentColor(el.props.flags);
  return (
    <div className="colors" role="radiogroup" aria-label="Colour">
      <button
        type="button"
        role="radio"
        aria-checked={cur === null}
        aria-label="No colour"
        title="No colour"
        className={`dot none${cur === null ? " on" : ""}`}
        onClick={() => onFlags(setColorFlag(el.props.flags, null))}
      />
      {colors.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={cur === c}
          aria-label={COLOR_NAMES[c] ?? c}
          title={COLOR_NAMES[c] ?? c}
          className={`dot${cur === c ? " on" : ""}`}
          style={{ "--c": `var(--flag${c.replace(".", "-")})` } as CSSProperties}
          onClick={() => onFlags(setColorFlag(el.props.flags, c))}
        />
      ))}
    </div>
  );
}

export function usesLabel(el: Element): boolean {
  return getEntry(el.type)?.usesLabel ?? false;
}
